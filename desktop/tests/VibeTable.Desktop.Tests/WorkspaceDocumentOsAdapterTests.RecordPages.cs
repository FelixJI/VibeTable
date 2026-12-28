using System.Text.Json;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

public sealed partial class WorkspaceDocumentOsAdapterTests
{
    [TestMethod]
    public async Task RecordPinsRequireMatchingRevisionsAndCurrentWorkspace()
    {
        using var directory = new TemporaryDirectory();
        const string type = "document.recordPinsRequested";
        const string method = "fileHistory.queryRecordPins";
        const string query = """
            {"recordScope":{"tableId":"orders","keyword":"签收","filters":[]},
             "labelFields":["name"],"offset":0,"limit":50}
            """;
        const string source = "33333333-3333-4333-8333-333333333333";
        const string newer = "44444444-4444-4444-8444-444444444444";
        const string pinned = """
            {"revisionId":"33333333-3333-4333-8333-333333333333","kind":"formal","revisionOrdinal":1,"formalVersion":1,"localSequence":null}
            """;
        const string current = """
            {"revisionId":"44444444-4444-4444-8444-444444444444","kind":"autosave","revisionOrdinal":0,"formalVersion":null,"localSequence":2}
            """;
        const string prefix = """
            {"tableId":"orders","offset":0,"total":1,"version":"set-1","topologyRevision":14,"items":[
              {"linkId":"contract","recordId":"r1","title":"签收","summary":null,"role":"source",
               "documentId":"22222222-2222-4222-8222-222222222222","revisionId":"33333333-3333-4333-8333-333333333333",
               "versions":
            """;
        const string versions = """{"relativePath":"a/receipt.txt","pinned":""" + pinned + ""","effective":""" + current + "}";
        const string suffix = "}]}";
        const string valid = prefix + versions + suffix;
        var result = valid;
        var calls = new List<JsonElement>();
        using var handler = new RecordingHandler(request =>
        {
            using var body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            calls.Add(body.RootElement.Clone());
            return RpcSuccess(body.RootElement, result);
        });
        using var gateway = Gateway(handler);
        using var adapter = Adapter(directory.Path, gateway, [method]);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);

        async Task Expect(string expected, string? failure = null, bool stale = false)
        {
            int before = sink.Replies.Count;
            var request = stale ? Request(type, "stale", query) : Request(type, "review", query, WorkspaceScope());
            await controller.DispatchAsync(request);
            Assert.HasCount(before + 1, sink.Replies);
            var reply = sink.Replies.Last();
            Assert.AreEqual(expected, reply.Type);
            var payload = JsonSerializer.SerializeToElement(reply.Payload, new JsonSerializerOptions(JsonSerializerDefaults.Web));
            if (failure is not null)
                Assert.AreEqual(failure, payload.GetProperty("code").GetString());
            else
                Assert.IsTrue(JsonElement.DeepEquals(JsonDocument.Parse(result).RootElement, payload));
        }

        await Expect("operation.failed", "DOCUMENT_SESSION_STALE", stale: true);
        Assert.IsEmpty(calls);
        await Expect("document.recordPinsLoaded");
        Assert.AreEqual(method, calls.Single().GetProperty("method").GetString());
        Assert.IsTrue(JsonElement.DeepEquals(JsonDocument.Parse(query).RootElement, calls.Single().GetProperty("params")));
        result = valid.Replace(pinned, "null");
        await Expect("document.recordPinsLoaded");
        result = prefix + """{"relativePath":null,"pinned":null,"effective":null}""" + suffix;
        await Expect("document.recordPinsLoaded");

        foreach (string invalid in new[]
        {
            valid.Replace("orders", "other"), valid.Replace("\"total\":1", "\"total\":2"),
            valid.Replace("\"summary\":null", "\"summary\":\"hidden\""),
            valid.Replace("source", "bad-role"), valid.Replace(newer, source),
            valid.Replace(pinned, pinned.Replace(source, newer)), valid.Replace(current, "null"),
            valid.Replace("\"localSequence\":2", "\"localSequence\":0"),
            valid.Replace("\"localSequence\":2", "\"localSequence\":null"),
            valid.Replace("\"formalVersion\":1", "\"formalVersion\":null"),
            valid.Replace("\"topologyRevision\":14", "\"topologyRevision\":-1"),
            valid.Replace("22222222-2222-4222-8222-222222222222", "wrong"),
        })
        {
            result = invalid;
            await Expect("operation.failed", "DOCUMENT_LIST_INVALID");
        }
    }
}
