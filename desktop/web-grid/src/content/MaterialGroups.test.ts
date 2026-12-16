import { DOMWrapper, flushPromises, mount } from "@vue/test-utils";
import { NCheckbox, NSelect } from "naive-ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostBridge } from "@/bridge/hostBridge";
import DocumentInspector from "@/components/files/DocumentInspector.vue";
import type { MaterialGroup, MaterialGroupSnapshot, MaterialMember } from "@/contracts/generated/workbench";
import type { FileDocumentQuery, FileRevisionTreeProjection } from "@/contracts/workspaceV2Bridge";
import { setHostBridgeForTesting } from "@/services/bridgeContext";
import { setWorkspaceV2UiPort, type WorkspaceV2UiPort } from "@/services/workspaceV2UiPort";
import type { DocumentEntry } from "@/stores/documentWorkspaceStore";

const uuid = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, "0")}`;
const entry: DocumentEntry = {
  documentId: uuid(1), entryHandle: "old", displayName: "contract.docx", relativePath: "A/contract.docx", extension: "docx",
  authority: "workspace", availability: "available", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  sizeBytes: 100, effectiveRevisionCreatedAt: "2026-08-12T00:00:00Z", formalVersion: 2, status: "active",
  capabilities: ["history", "diff"], effectiveRevisionId: uuid(12), versionLabel: "V2",
};
const pdf: DocumentEntry = {
  ...entry, documentId: uuid(2), displayName: "contract.pdf", relativePath: "A/contract.pdf", extension: "pdf",
  mimeType: "application/pdf", effectiveRevisionId: uuid(21), versionLabel: "V1", formalVersion: 1,
};
const signed: DocumentEntry = {
  ...pdf, documentId: uuid(3), relativePath: "A/signed/contract.pdf", effectiveRevisionId: uuid(31), availability: "missing",
};
const files = [entry, pdf, signed, { ...pdf, documentId: uuid(4), relativePath: "B/contract.pdf", effectiveRevisionId: uuid(41) }];
const members: MaterialMember[] = [
  { documentId: entry.documentId, revisionId: uuid(11), purpose: "draft", representative: true },
  { documentId: pdf.documentId, revisionId: uuid(21), purpose: "publication", representative: false },
  { documentId: signed.documentId, revisionId: uuid(31), purpose: "signed", representative: false },
];
const snapshot: MaterialGroupSnapshot = {
  group: { contractVersion: "1.0", groupId: uuid(91), title: "Final", members, pairConfirmed: true }, revision: "cas-1",
};
function history(file: DocumentEntry): FileRevisionTreeProjection {
  const ids = file === entry ? [uuid(11), uuid(12)] : [file.effectiveRevisionId!];
  return {
    documentId: file.documentId, effectiveRevisionId: file.effectiveRevisionId!,
    revisions: ids.map((revisionId, i) => ({
      contractVersion: "2.0", revisionId, documentId: file.documentId, parentRevisionId: i ? ids[0]! : null,
      revisionOrdinal: i + 1, localSequence: null, formalVersion: i + 1, kind: "formal",
      objectId: "object", contentHash: "hash", size: 20, mimeType: file.mimeType, createdAt: file.effectiveRevisionCreatedAt,
      createdBy: "local", deviceId: "device", comment: null, restoredFromRevisionId: null,
    })),
  };
}
const selector = (id: string) => `[data-testid="material-${id}"]`;
const body = () => new DOMWrapper(document.body);
const get = (id: string) => body().get(selector(id));
const row = (n: number) => body().get(`${selector("member")}[data-document-id="${uuid(n)}"]`);
async function click(id: string, documentNumber?: number) {
  await (documentNumber ? row(documentNumber).get(selector(id)) : get(id)).trigger("click");
  await flushPromises();
}
function host(initial: MaterialGroupSnapshot[] = [snapshot], available = files) {
  let items = initial;
  let grant = 0;
  const request = vi.fn(async (type: string, payload: Record<string, unknown>): Promise<unknown> => {
    if (type === "materialGroup.listByDocument") {
      const { offset, limit } = payload as { offset: number; limit: number };
      return { items: items.slice(offset, offset + limit), total: items.length };
    }
    if (type === "materialGroup.commit") {
      const result = { group: payload.group as MaterialGroup, revision: "cas-2" };
      items = [result];
      return result;
    }
    if (type === "materialGroup.delete") {
      items = items.filter(item => item.group.groupId !== payload.groupId);
      return { groupId: payload.groupId };
    }
    if (type === "document.listRequested") {
      const query = payload.query as FileDocumentQuery;
      const ids = query.filters.filter(filter => filter.field === "documentId").map(filter => filter.value);
      grant++;
      return {
        entries: available.filter(file => !ids.length || ids.includes(file.documentId)).map(file => ({
          ...file, currentRevision: file.versionLabel, entryHandle: `grant-${grant}`,
        })), nextCursor: null,
      };
    }
    if (type === "document.openRequested") return { entryHandle: payload.entryHandle, action: "open" };
    throw new Error(`unexpected ${type}`);
  });
  const readTree = vi.fn(async ({ params }: { params: { documentId: string } }) => history(files.find(file => file.documentId === params.documentId)!));
  setWorkspaceV2UiPort({ request: readTree } as unknown as WorkspaceV2UiPort);
  setHostBridgeForTesting({ request } as unknown as HostBridge);
  return { request, readTree };
}
function inspector() {
  const wrapper = mount(DocumentInspector, {
    attachTo: document.body, props: { entry, workspaceScope: "a:1", activeTab: "preview", busy: false },
  });
  const choose = async (id: string, value: string, index = 0) => {
    const select = wrapper.findAllComponents(NSelect).filter(item => item.attributes("data-testid") === `material-${id}`)[index]!;
    expect(select.props("options")).toContainEqual(expect.objectContaining({ value }));
    select.vm.$emit("update:value", value);
    await flushPromises();
  };
  const check = async (id: string, index = 0) => {
    const checkbox = wrapper.findAllComponents(NCheckbox).filter(item => item.attributes("data-testid") === `material-${id}`)[index]!;
    checkbox.vm.$emit("update:checked", !checkbox.props("checked"));
    await flushPromises();
  };
  return { wrapper, choose, check };
}

afterEach(() => {
  setWorkspaceV2UiPort(null);
  setHostBridgeForTesting(null);
  document.body.replaceChildren();
});

describe("version materials in the document inspector", () => {
  it("requires explicit pins and matches distinct signed evidence to exactly one representative", async () => {
    const { request } = host([]);
    const { wrapper, choose, check } = inspector();
    expect(request).not.toHaveBeenCalled();
    await click("groups-toggle");
    expect(get("empty").text()).toContain("还没有加入");
    await click("group-new");
    await get("group-title").get("input").setValue(" Final ");
    expect(get("add").attributes("disabled")).toBeDefined();
    await choose("revision", uuid(11));
    await click("add");
    await choose("document", entry.documentId);
    await choose("revision", uuid(11));
    expect(get("duplicate").text()).toContain("已有");
    expect(get("add").attributes("disabled")).toBeDefined();
    await choose("revision", uuid(12));
    await click("add");
    expect(body().findAll(selector("member"))).toHaveLength(2);
    await body().findAll(selector("remove"))[1]!.trigger("click");
    for (const member of members.slice(1)) {
      await choose("document", member.documentId);
      await choose("revision", member.revisionId);
      await choose("purpose", member.purpose);
      await click("add");
    }
    await check("representative");
    expect(get("group-save").attributes("disabled")).toBeDefined();
    await check("pair-confirm");
    await check("representative", 1);
    expect(get("group-save").attributes("disabled")).toBeDefined();
    expect(row(1).attributes("data-representative")).toBe("false");
    await check("representative");
    await check("pair-confirm");
    await choose("edit-purpose", "signed", 1);
    expect(get("group-save").attributes("disabled")).toBeDefined();
    await choose("edit-purpose", "publication", 1);
    await check("pair-confirm");
    await click("group-save");
    expect(request).toHaveBeenCalledWith("materialGroup.commit", {
      group: { ...snapshot.group, groupId: expect.any(String) }, expectedRevision: null, idempotencyKey: expect.any(String),
    });
    expect(get("success").text()).toContain("已保存");
    expect(get("confirmed").text()).toContain("已人工确认");
    expect(get("groups").text()).not.toContain("B/contract.pdf");
    await click("close");
    expect(wrapper.emitted("refreshDocuments")).toEqual([[]]);
    wrapper.unmount();
  });

  it("resolves exact identities and reauthorizes an older revision, even without the local working copy", async () => {
    const { request, readTree } = host();
    const { wrapper } = inspector();
    await click("groups-toggle");
    expect(request).toHaveBeenNthCalledWith(2, "document.listRequested", expect.objectContaining({ query: {
      logic: "or", filters: members.map(item => ({ field: "documentId", operator: "eq", value: item.documentId })),
      limit: 3, cursor: null, sort: [{ field: "documentId", direction: "asc" }],
    } }));
    expect(readTree).toHaveBeenCalledTimes(3);
    expect(row(1).get(selector("version")).text()).toContain("V1");
    expect(row(1).get(selector("review")).text()).toContain("V2");
    expect(row(3).get(selector("status")).text()).toContain("本地工作文件缺失");
    await click("open", 3);
    expect(request).toHaveBeenLastCalledWith("document.openRequested", {
      documentId: uuid(3), revisionId: uuid(31), entryHandle: "grant-2", mode: "revision",
    });
    await click("open", 1);
    expect(request).toHaveBeenLastCalledWith("document.openRequested", {
      documentId: uuid(1), revisionId: uuid(11), entryHandle: "grant-3", mode: "revision",
    });
    await click("locate", 1);
    expect(wrapper.emitted("locateMaterial")).toEqual([[uuid(1), uuid(11)]]);
    expect(wrapper.emitted("refreshDocuments")).toBeUndefined();
    wrapper.unmount();
  });

  it("opens an existing PDF pin by its own MIME after a rename to another allowed suffix", async () => {
    const renamed = { ...pdf, relativePath: "A/proof.txt", extension: "txt", displayName: "proof.txt" };
    const { request } = host([snapshot], [entry, renamed, signed]);
    const { wrapper } = inspector();
    await click("groups-toggle");
    expect(row(2).get(selector("open")).attributes("disabled")).toBeUndefined();
    await click("open", 2);
    expect(request).toHaveBeenLastCalledWith("document.openRequested", expect.objectContaining({
      documentId: pdf.documentId, revisionId: uuid(21), mode: "revision",
    }));
    wrapper.unmount();
  });

  it("restarts candidate paging after a stale cursor without losing the draft", async () => {
    const { request } = host();
    const { wrapper } = inspector();
    await click("groups-toggle");
    request.mockResolvedValueOnce({ entries: [entry], nextCursor: "old-page" });
    await click("group-edit");
    await get("group-title").get("input").setValue("Draft title");
    request.mockRejectedValueOnce(new Error("stale cursor"));
    await click("more");
    expect(body().find(selector("more")).exists()).toBe(false);
    await click("retry");
    expect(request.mock.calls.at(-1)?.[1].query).toMatchObject({ cursor: null });
    expect(get("group-title").get("input").element.value).toBe("Draft title");
    expect(body().findAll(selector("member"))).toHaveLength(members.length);
    wrapper.unmount();
  });

  it("keeps invalidation through edits and reloads authority on cancel", async () => {
    const { request } = host();
    const { wrapper, choose } = inspector();
    await click("groups-toggle");
    await click("group-edit");
    await wrapper.setProps({ entry: { ...entry, entryHandle: "refreshed" } });
    await choose("edit-purpose", "supporting", 1);
    expect(get("changed").text()).toContain("文件列表已更新");
    request.mockResolvedValueOnce({ total: 1, items: [snapshot] })
      .mockResolvedValueOnce({ entries: [entry, signed], nextCursor: null });
    await click("cancel");
    expect(body().find(selector("changed")).exists()).toBe(false);
    expect(row(2).get(selector("status")).text()).toContain("文件已移除");
    expect(request.mock.calls.some(([name]) => name === "materialGroup.commit")).toBe(false);
    wrapper.unmount();
  });

  it("reports history failure separately from unsupported formats and recovers on refresh", async () => {
    const { readTree } = host();
    readTree.mockRejectedValueOnce(new Error("timeout"));
    const { wrapper } = inspector();
    await click("groups-toggle");
    expect(row(1).get(selector("status")).text()).toContain("无法读取修订历史");
    expect(row(1).get(selector("open")).attributes("disabled")).toBeDefined();
    await click("refresh");
    expect(row(1).get(selector("version")).text()).toContain("V1");
    expect(row(1).get(selector("open")).attributes("disabled")).toBeUndefined();
    wrapper.unmount();
  });

  it("keeps a draft bound to its original file off-page until the workspace epoch changes", async () => {
    const { request } = host();
    const { wrapper } = inspector();
    await click("groups-toggle");
    await click("group-edit");
    await get("group-title").get("input").setValue("Second page");
    await wrapper.setProps({ entry: null });
    await wrapper.setProps({ entry: pdf });
    expect(get("groups").text()).toContain(entry.relativePath);
    expect((get("group-title").get("input").element as HTMLInputElement).value).toBe("Second page");
    await click("group-save");
    expect(request).toHaveBeenCalledWith("materialGroup.commit", expect.objectContaining({
      expectedRevision: "cas-1", group: expect.objectContaining({ title: "Second page", groupId: snapshot.group.groupId }),
    }));
    expect(request).toHaveBeenLastCalledWith("document.listRequested", expect.anything());
    expect(request.mock.calls.filter(([name]) => name === "materialGroup.listByDocument").at(-1)?.[1].documentId).toBe(entry.documentId);
    await click("group-edit");
    await wrapper.setProps({ entry: null, workspaceScope: "b:2" });
    await flushPromises();
    expect(body().find(selector("groups")).exists()).toBe(false);
    wrapper.unmount();
  });

  it("flags a sibling leaf even after the pinned version becomes effective again", async () => {
    const { readTree } = host([{ ...snapshot, group: { ...snapshot.group, pairConfirmed: false,
      members: [{ ...members[0]!, revisionId: uuid(12) }] } }]);
    const tree = history(entry);
    const sibling = { ...tree.revisions[1]!, revisionId: uuid(13), revisionOrdinal: 3, formalVersion: 3 };
    readTree.mockResolvedValueOnce({ ...tree, revisions: [...tree.revisions, sibling] });
    const { wrapper } = inspector();
    await click("groups-toggle");
    expect(row(1).get(selector("review")).text()).toContain("分支修订");
    expect(row(1).attributes("data-revision-id")).toBe(uuid(12));
    expect(row(1).get(selector("version")).text()).toContain("V2");
    await click("refresh");
    expect(row(1).find(selector("review")).exists()).toBe(false);
    wrapper.unmount();
  });

  it("rechecks the pinned MIME and version if opening discovers a newer effective revision", async () => {
    const { request, readTree } = host();
    const { wrapper } = inspector();
    await click("groups-toggle");
    const latest = { ...pdf, effectiveRevisionId: uuid(22), formalVersion: 2, versionLabel: "V2" };
    request.mockResolvedValueOnce({ entries: [{ ...latest, currentRevision: "V2", entryHandle: "new" }], nextCursor: null });
    readTree.mockResolvedValueOnce({ ...history(latest), revisions: [...history(pdf).revisions, ...history(latest).revisions] });
    await click("open", 2);
    expect(row(2).get(selector("review")).text()).toContain("V2");
    expect(row(2).get(selector("version")).text()).toContain("V1");
    expect(row(2).get(selector("open")).attributes("disabled")).toBeUndefined();
    wrapper.unmount();
  });

  it("keeps an existing confirmation but cannot pair missing evidence with another representative", async () => {
    host([snapshot], [entry, pdf]);
    const { wrapper, check } = inspector();
    await click("groups-toggle");
    await click("group-edit");
    expect(get("group-save").attributes("disabled")).toBeUndefined();
    await check("representative", 1);
    const confirm = wrapper.findAllComponents(NCheckbox).find(item => item.attributes("data-testid") === "material-pair-confirm");
    expect(confirm?.props("disabled")).toBe(true);
    expect(get("group-save").attributes("disabled")).toBeDefined();
    await click("remove", 3);
    expect(get("group-save").attributes("disabled")).toBeUndefined();
    wrapper.unmount();
  });

  it("preserves edits when a member disappears between selection and save", async () => {
    const { request } = host();
    const { wrapper } = inspector();
    await click("groups-toggle");
    await click("group-edit");
    await get("group-title").get("input").setValue("Edited");
    await flushPromises();
    request.mockResolvedValueOnce({ error: { code: "content_model.not_found", path: "group.members[1]", message: "gone" } });
    await click("group-save");
    expect(get("error").text()).toContain("A/contract.pdf");
    await click("remove", 2);
    await click("group-save");
    expect(request).toHaveBeenCalledWith("materialGroup.commit", expect.objectContaining({
      expectedRevision: "cas-1", group: expect.objectContaining({ title: "Edited", members: [members[0], members[2]] }),
    }));
    wrapper.unmount();
  });

  it("discards an outdated CAS draft and deletes only the group on last removal", async () => {
    const { request } = host();
    const { wrapper } = inspector();
    await click("groups-toggle");
    await click("group-edit");
    await click("remove", 3);
    const fresh = { ...snapshot, revision: "cas-new", group: {
      ...snapshot.group, members: members.slice(0, 1), pairConfirmed: false,
    } };
    request.mockResolvedValueOnce({ error: { code: "content_model.edit_conflict", message: "changed" } })
      .mockResolvedValueOnce({ items: [fresh], total: 1 });
    await click("group-save");
    expect(request).toHaveBeenCalledWith("materialGroup.commit", expect.objectContaining({
      group: { ...snapshot.group, members: members.slice(0, 2), pairConfirmed: false }, expectedRevision: "cas-1",
    }));
    expect(get("error").text()).toContain("他人更改");
    await click("group-edit");
    await click("remove", 1);
    await click("delete-confirm");
    expect(request).toHaveBeenCalledWith("materialGroup.delete", {
      groupId: uuid(91), expectedRevision: "cas-new", idempotencyKey: expect.any(String),
    });
    expect(request.mock.calls.filter(([type]) => type === "materialGroup.commit")).toHaveLength(1);
    expect(request.mock.calls.some(([type]) => type.startsWith("recordDocumentLink.") || type.includes("unlink"))).toBe(false);
    expect(get("empty").text()).toContain("还没有加入");
    wrapper.unmount();
  });

  it("pages a read-only group list and distinguishes lookup failure from a broken pin", async () => {
    const { request } = host(Array.from({ length: 6 }, (_, index) => ({
      ...snapshot, group: { ...snapshot.group, groupId: uuid(100 + index), title: `v${index + 1}` },
    })));
    const { wrapper } = inspector();
    await wrapper.setProps({ readOnly: true });
    await click("groups-toggle");
    expect(body().findAll(selector("group"))).toHaveLength(5);
    expect(get("group-new").attributes("disabled")).toBeDefined();
    expect(get("group-edit").attributes("disabled")).toBeDefined();
    expect(get("group-delete").attributes("disabled")).toBeDefined();
    expect(request.mock.calls.filter(([type]) => type === "document.listRequested")).toHaveLength(1);
    await click("next");
    expect(request).toHaveBeenCalledWith("materialGroup.listByDocument", { documentId: entry.documentId, offset: 5, limit: 5 });
    expect(get("group").text()).toContain("v6");
    request.mockResolvedValueOnce({ items: [snapshot], total: 1 }).mockRejectedValueOnce(new Error("host unavailable"));
    await click("prev");
    expect(get("groups").text()).toContain("host unavailable");
    expect(get("status").text()).toContain("无法查询");
    expect(get("open").attributes("disabled")).toBeDefined();
    await click("refresh");
    expect(get("open").attributes("disabled")).toBeUndefined();
    wrapper.unmount();
  });

  it("retires a delayed candidate history and never follows current when a fresh open is denied", async () => {
    const { request, readTree } = host();
    const { wrapper, choose } = inspector();
    await click("groups-toggle");
    await click("group-edit");
    let finish!: (value: FileRevisionTreeProjection) => void;
    readTree.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await choose("document", pdf.documentId);
    await choose("document", entry.documentId);
    await choose("revision", uuid(12));
    finish(history(pdf));
    await flushPromises();
    await click("add");
    expect(body().findAll(selector("member")).at(-1)!.attributes("data-revision-id")).toBe(uuid(12));
    await click("cancel");
    request.mockResolvedValueOnce({ entries: [{ ...entry, capabilities: ["history"] }], nextCursor: null });
    await click("open", 1);
    expect(get("error").text()).toContain("未改为打开当前版本");
    expect(request.mock.calls.some(([type]) => type === "document.openRequested")).toBe(false);
    wrapper.unmount();
  });

  it("does not dispatch a second host action after the workspace epoch retires", async () => {
    const { request } = host();
    const { wrapper } = inspector();
    await click("groups-toggle");
    let finish!: (value: unknown) => void;
    request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await click("open", 1);
    await wrapper.setProps({ workspaceScope: "b:2" });
    finish({ entries: [{ ...entry, entryHandle: "late" }], nextCursor: null });
    await flushPromises();
    expect(request.mock.calls.some(([type]) => type === "document.openRequested")).toBe(false);
    expect(body().find(selector("groups")).exists()).toBe(false);
    expect(wrapper.emitted("refreshDocuments")).toBeUndefined();
    wrapper.unmount();
  });

  it("keeps missing file and missing revision distinct and surfaces failed writes without optimistic changes", async () => {
    const { request } = host([{ ...snapshot, group: { ...snapshot.group, members: [
      { ...members[0]!, revisionId: uuid(99) }, { ...members[1]!, documentId: uuid(98) },
    ], pairConfirmed: false } }]);
    const { wrapper } = inspector();
    await click("groups-toggle");
    expect(row(98).text()).toContain("文件已移除");
    expect(row(98).get(selector("locate")).attributes("disabled")).toBeDefined();
    expect(row(1).text()).toContain("修订不存在");
    expect(row(1).get(selector("locate")).attributes("disabled")).toBeDefined();
    expect(row(1).get(selector("open")).attributes("disabled")).toBeDefined();
    await click("group-edit");
    const choices = wrapper.findAllComponents(NCheckbox).filter(item => item.attributes("data-testid") === "material-representative");
    expect(choices.map(item => item.props("disabled"))).toEqual([false, true]);
    await click("cancel");
    await click("group-delete");
    request.mockResolvedValueOnce({ error: { code: "content_model.persistence_failed", message: "write refused" } });
    await click("delete-confirm");
    expect(get("error").text()).toContain("write refused");
    expect(get("group").attributes("data-group-id")).toBe(uuid(91));
    expect(body().find(selector("success")).exists()).toBe(false);
    wrapper.unmount();
  });
});
