import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createHostBridge,
  type HostBridge,
  type WebViewLike,
} from "@/bridge/hostBridge";
import type { MaterialGroup } from "@/contracts/generated/workbench";
import { setHostBridgeForTesting } from "@/services/bridgeContext";
import { useContentModelService } from "./contentModelService";

describe("contentModelService", () => {
  beforeEach(() => vi.stubGlobal("crypto", { randomUUID: () => "operation-1" }));

  it("maps profile not-found to unconfigured and keeps writes closed", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({
        error: { code: "content_profile.not_found", message: "missing" },
      })
      .mockImplementationOnce(async (_type, payload) => ({
        profile: payload.profile,
        revision: "revision-1",
      }));
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const service = useContentModelService();
    await expect(service.loadProfile("articles")).resolves.toBeNull();

    await expect(service.commitProfile({
      contractVersion: "1.0",
      tableId: "articles",
      titleFieldId: "title",
      bodyFieldId: "body",
      summaryFieldId: null,
      searchableFieldIds: ["title", "body"],
    }, null)).resolves.toMatchObject({ revision: "revision-1" });
    expect(request).toHaveBeenLastCalledWith("contentProfile.commit", {
      profile: expect.objectContaining({ tableId: "articles" }),
      expectedRevision: null,
      idempotencyKey: "operation-1",
    });
  });

  it.each([
    { documentId: "22222222-2222-4222-8222-222222222222" },
    { status: "deleted" }, { availability: "unsafe" }, { entryHandle: "" }, { capabilities: [] },
    { capabilities: ["open", "history"] }, { availability: "missing", capabilities: ["history", "relink"] },
    { effectiveRevisionId: null }, { effectiveRevisionId: "invalid" },
    { extension: ".zip", relativePath: "docs/note.zip" }, { relativePath: "docs/note.txt.exe" },
    { mimeType: "application/pdf" }, { mimeType: null }, { mimeType: "" },
  ])("never opens a stale or untrusted grant or retries via the local file: %j", async overrides => {
    const documentId = "11111111-1111-4111-8111-111111111111";
    const request = vi.fn().mockResolvedValue({ nextCursor: null, entries: [{
      documentId, effectiveRevisionId: "33333333-3333-4333-8333-333333333333", entryHandle: "granted",
      status: "active", availability: "available", capabilities: ["history", "diff", "open"],
      extension: "txt", relativePath: "docs/note.txt", mimeType: "text/plain",
      ...overrides,
    }] });
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    await expect(useContentModelService().openLink({
      contractVersion: "1.0", documentId, tableId: "articles", recordId: "r1", linkId: "link", role: "reference", order: 1,
    }, () => true)).rejects.toThrow();
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith("document.listRequested", expect.objectContaining({
      query: expect.objectContaining({ filters: [{ field: "documentId", operator: "eq", value: documentId }] }),
    }));
  });

  it("sends closed material group requests through the host whitelist with CAS and idempotency", async () => {
    const documentId = "11111111-1111-4111-8111-111111111111";
    const group: MaterialGroup = {
      contractVersion: "1.0", groupId: "22222222-2222-4222-8222-222222222222", title: "Final", pairConfirmed: false,
      members: [{ documentId, revisionId: "33333333-3333-4333-8333-333333333333", purpose: "draft", representative: false }],
    };
    const snapshot = { group, revision: "cas-1" };
    const replies = [{ items: [], total: 0 }, snapshot, { error: { code: "content_model.edit_conflict", message: "changed" } },
      { groupId: "other" }, { groupId: group.groupId }];
    const listeners = new Set<(event: { readonly data: unknown }) => void>();
    const postMessage = vi.fn((envelope: unknown) => {
      const { type, requestId } = envelope as { type: string; requestId: string };
      queueMicrotask(() => {
        for (const listener of listeners) listener({ data: { type, requestId, payload: replies.shift() } });
      });
    });
    const webview: WebViewLike = {
      postMessage,
      addEventListener: (_, listener) => { listeners.add(listener); },
      removeEventListener: (_, listener) => { listeners.delete(listener); },
    };
    const bridge = createHostBridge({ webview, timeoutMs: 1_000 });
    bridge.start();
    setHostBridgeForTesting(bridge);
    try {
      const service = useContentModelService();
      await expect(service.listMaterialGroups({ documentId, offset: 0, limit: 5 })).resolves.toEqual({ items: [], total: 0 });
      await expect(service.commitMaterialGroup(group, null)).resolves.toEqual(snapshot);
      await expect(service.commitMaterialGroup(group, snapshot.revision)).rejects.toMatchObject({ code: "content_model.edit_conflict" });
      await expect(service.deleteMaterialGroup(group.groupId, snapshot.revision)).rejects.toThrow("未收到匹配");
      await expect(service.deleteMaterialGroup(group.groupId, snapshot.revision)).resolves.toEqual({ groupId: group.groupId });
      expect(postMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({
        type: "materialGroup.commit", payload: { group, expectedRevision: null, idempotencyKey: "operation-1" },
      }));
      expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
        type: "materialGroup.delete", payload: { groupId: group.groupId, expectedRevision: "cas-1", idempotencyKey: "operation-1" },
      }));
    } finally {
      bridge.stop();
      setHostBridgeForTesting(null);
    }
  });

  it("commits all content field changes as one digest-guarded row update", async () => {
    const receipt = {
      contractVersion: "2.0",
      status: "applied",
      changeSetId: "change-1",
      affectedRows: [],
      computedFields: {},
      newRevision: "data_0002",
      emittedEvents: [],
      warnings: [],
    } as const;
    const request = vi.fn().mockResolvedValue(receipt);
    setHostBridgeForTesting({ request } as unknown as HostBridge);

    await expect(useContentModelService().commitRecord({
      tableId: "articles",
      schemaRevision: "schema_0002",
      recordId: "record-1",
      values: { title: "Edited", body: "Durable violet body" },
      expectedDigest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    })).resolves.toBe(receipt);

    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith("mutation.apply", {
      contractVersion: "2.0",
      requestId: "operation-1",
      idempotencyKey: "operation-1",
      tableId: "articles",
      schemaRevision: "schema_0002",
      operations: [{
        kind: "update",
        recordId: "record-1",
        values: { title: "Edited", body: "Durable violet body" },
      }],
      actor: { type: "user", id: "local", displayName: null },
      expectedRevision: null,
      expectedDigest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
  });

  it("serializes a sidecar-valid actor through the real HostBridge request envelope", async () => {
    const posted: unknown[] = [];
    const listeners: Array<(event: { readonly data: unknown }) => void> = [];
    const webview: WebViewLike = {
      postMessage(message) {
        posted.push(message);
        const envelope = message as { type: string; requestId: string };
        queueMicrotask(() => {
          for (const listener of listeners) {
            listener({
              data: {
                type: envelope.type,
                requestId: envelope.requestId,
                payload: {
                  contractVersion: "2.0",
                  status: "applied",
                  changeSetId: "change-1",
                  affectedRows: [],
                  computedFields: {},
                  newRevision: "data_0002",
                  emittedEvents: [],
                  warnings: [],
                },
              },
            });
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
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1_000,
      generateRequestId: () => "bridge-request-1",
    });
    bridge.start();
    setHostBridgeForTesting(bridge);

    await useContentModelService().commitRecord({
      tableId: "articles",
      schemaRevision: "schema_0002",
      recordId: "record-1",
      values: { title: "Edited", body: "Durable violet body" },
      expectedDigest: null,
    });

    expect(posted).toEqual([expect.objectContaining({
      type: "mutation.apply",
      requestId: "bridge-request-1",
      payload: expect.objectContaining({
        actor: { type: "user", id: "local", displayName: null },
      }),
    })]);
    bridge.stop();
  });
});
