using System.Net;
using System.Text;
using System.Text.Json;
using VibeTable.Contracts;
using VibeTable.Desktop.Services;
using VibeTable.Infrastructure.PocketBase;
using VibeTable.Workspace.Diff;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed partial class WorkspaceDocumentOsAdapterTests
{
    [TestMethod]
    public void DocumentControllerHandlesOnlyTheClosedBrowseAndDiffUnion()
    {
        foreach (string type in new[]
        {
            "document.listRequested",
            "document.unlinkedRecordsRequested",
            "document.recordPinsRequested",
            "document.recordSelectionVersionRequested",
            "document.openRequested",
            "document.revealRequested",
            "document.previewRequested",
            "document.diffRequested",
            "document.diffCancelRequested",
            "document.diffPageRequested",
            "document.diffCloseRequested",
            "document.diffExportRequested",
            "document.pickRequested",
            "document.relinkRequested",
        })
        {
            Assert.IsTrue(DocumentBrowseRequestController.Handles(type), type);
        }
        Assert.IsFalse(DocumentBrowseRequestController.Handles("document.rawRequested"));
        Assert.IsFalse(DocumentBrowseRequestController.Handles("file.uploadRequested"));
    }

    [TestMethod]
    public async Task RecordAndGlobalListsKeepSeparateScopesAndForwardTheRequestedCursor()
    {
        using var directory = new TemporaryDirectory();
        JsonElement? sent = null;
        using var handler = new RecordingHandler(request =>
        {
            using var body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            Assert.AreEqual("fileHistory.queryDocuments", body.RootElement.GetProperty("method").GetString());
            sent = body.RootElement.GetProperty("params").Clone();
            return RpcSuccess(body.RootElement, """{"documents":[],"nextCursor":"next-page","topologyRevision":17}""");
        });
        using var gateway = Gateway(handler);
        using var adapter = Adapter(directory.Path, gateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod, WorkspaceDocumentOsAdapter.QueryRecordDocumentsMethod]);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);

        await controller.DispatchAsync(Request("document.listRequested", "record",
            """{"authority":"workspace","scope":{"kind":"record","collection":"orders","itemId":123}}"""));
        var record = (DocumentListPayload)sink.Replies.Single().Payload!;
        Assert.AreEqual("orders", record.Collection);
        Assert.AreEqual("123", record.ItemId);
        Assert.IsEmpty(record.Entries);
        Assert.IsNull(sent);

        await controller.DispatchAsync(Request("document.listRequested", "invalid",
            """{"authority":"workspace","scope":{"kind":"global"},"query":{"unexpected":true}}"""));
        var failure = sink.Replies.Last();
        Assert.AreEqual("operation.failed", failure.Type);
        Assert.AreEqual("FILE_QUERY_INVALID", JsonSerializer.SerializeToElement(failure.Payload).GetProperty("code").GetString());
        Assert.IsNull(sent);

        var query = DocumentQueryInput.Default with { ReferenceState = "unlinked", Limit = 12, Cursor = "previous-page" };
        await controller.DispatchAsync(Request("document.listRequested", "continued",
            JsonSerializer.Serialize(new { authority = "workspace", scope = new { kind = "global" }, query })));
        Assert.AreEqual("document.listLoaded", sink.Replies.Last().Type);
        Assert.IsTrue(JsonElement.DeepEquals(JsonSerializer.SerializeToElement(query), sent!.Value));
        Assert.AreEqual("unlinked", sent.Value.GetProperty("referenceState").GetString());
        var global = (DocumentListPayload)sink.Replies.Last().Payload!;
        Assert.AreEqual("next-page", global.NextCursor);
        Assert.AreEqual(17UL, global.TopologyRevision);
        Assert.IsNull(global.Collection);
        Assert.IsFalse(sent.Value.TryGetProperty("recordScope", out _));
        var web = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        Assert.IsFalse(JsonSerializer.SerializeToElement(global, web).TryGetProperty("recordSummary", out _));
    }

    [TestMethod]
    public async Task UnlinkedRecordsUseTheExactTableQueryAndRejectStaleOrPartialPages()
    {
        using var directory = new TemporaryDirectory();
        const string type = "document.unlinkedRecordsRequested";
        const string query = """
            {"recordScope":{"tableId":"orders","keyword":"陈工","filters":[
              {"field":"source.amount","operator":"in","value":[9007199254740993,1.0000000000000001]}]},
             "labelFields":["name","project"],"offset":50,"limit":2}
            """;
        const string page = """
            {"tableId":"orders","offset":50,"matchedRecords":55,"linkedRecords":3,"version":"set-2","items":[
              {"recordId":"r1","title":"陈工","summary":"新馆立项"},
              {"recordId":"r2","title":"陈工","summary":null}]}
            """;
        var result = page;
        var calls = new List<JsonElement>();
        using var handler = new RecordingHandler(request =>
        {
            using var body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            calls.Add(body.RootElement.Clone());
            return RpcSuccess(body.RootElement, result);
        });
        using var gateway = Gateway(handler);
        using var adapter = Adapter(directory.Path, gateway, ["fileHistory.queryUnlinkedRecords"]);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);

        var valid = Request(type, "gaps", query, WorkspaceScope());
        await controller.DispatchAsync(valid);
        var reply = sink.Replies.Single();
        Assert.AreEqual("document.unlinkedRecordsLoaded", reply.Type);
        Assert.AreEqual("fileHistory.queryUnlinkedRecords", calls.Single().GetProperty("method").GetString());
        Assert.IsTrue(JsonElement.DeepEquals(valid.Payload, calls.Single().GetProperty("params")));
        Assert.IsTrue(JsonElement.DeepEquals(JsonDocument.Parse(page).RootElement,
            JsonSerializer.SerializeToElement(reply.Payload, new JsonSerializerOptions(JsonSerializerDefaults.Web))));

        async Task Reject(RoutedWebRequest request, string code)
        {
            int before = sink.Replies.Count;
            await controller.DispatchAsync(request);
            Assert.HasCount(before + 1, sink.Replies);
            var failure = sink.Replies.Last();
            Assert.AreEqual("operation.failed", failure.Type);
            Assert.AreEqual(code, JsonSerializer.SerializeToElement(failure.Payload).GetProperty("code").GetString());
        }
        await Reject(Request(type, "stale", query), "DOCUMENT_SESSION_STALE");
        foreach (string invalid in new[]
        {
            query.Replace("50", "-1"), query.Replace("\"limit\":2", "\"limit\":101"),
            query.Replace("project", "name"), query.Replace("orders", ""),
            query.Replace("\"offset\":", "\"offset\":0,\"offset\":"),
            query.Replace("\"limit\":", "\"referenceState\":\"linked\",\"limit\":"),
        })
            await Reject(Request(type, "bad", invalid, WorkspaceScope()), "FILE_QUERY_INVALID");
        Assert.HasCount(1, calls);

        // An older responder must not populate labels outside the current visible fields.
        foreach (string fields in new[] { "[]", """["name"]""" })
            await Reject(Request(type, "hidden", query.Replace("""["name","project"]""", fields), WorkspaceScope()),
                "DOCUMENT_LIST_INVALID");

        foreach (string invalid in new[]
        {
            page.Replace("orders", "other"), page.Replace("50", "49"),
            page.Replace("set-2", ""), page.Replace("r2", "r1"),
            page.Replace("55", "54"), page.Replace("55", "2"), page.Replace("null", "1"),
            page.Replace("\"title\":", "\"path\":\"elsewhere\",\"title\":"),
        })
        {
            result = invalid;
            await Reject(valid, "DOCUMENT_LIST_INVALID");
        }
    }

    [TestMethod]
    public async Task RecordSelectionVersionUsesTheSamePredicateAndRequiresItsOwnCapability()
    {
        using var directory = new TemporaryDirectory();
        const string type = "document.recordSelectionVersionRequested";
        const string method = "fileHistory.readRecordSelectionVersion";
        const string query = """
            {"tableId":"orders","keyword":"陈工","filters":[
              {"field":"station.number","operator":"in","value":[9007199254740993,1.0000000000000001]}]}
            """;
        const string receipt = """{"tableId":"orders","version":"selection-2"}""";
        var result = receipt;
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

        var valid = Request(type, "check", query, WorkspaceScope());
        await controller.DispatchAsync(valid);
        var reply = sink.Replies.Single();
        Assert.AreEqual("document.recordSelectionVersionLoaded", reply.Type);
        Assert.IsTrue(JsonElement.DeepEquals(JsonDocument.Parse(receipt).RootElement,
            JsonSerializer.SerializeToElement(reply.Payload)));
        Assert.AreEqual(method, calls.Single().GetProperty("method").GetString());
        Assert.IsTrue(JsonElement.DeepEquals(valid.Payload, calls.Single().GetProperty("params")));

        async Task Reject(RoutedWebRequest request, string code)
        {
            int before = sink.Replies.Count;
            await controller.DispatchAsync(request);
            Assert.HasCount(before + 1, sink.Replies);
            var failure = sink.Replies.Last();
            Assert.AreEqual("operation.failed", failure.Type);
            Assert.AreEqual(code, JsonSerializer.SerializeToElement(failure.Payload).GetProperty("code").GetString());
        }
        await Reject(Request(type, "stale", query), "DOCUMENT_SESSION_STALE");
        await Reject(Request(type, "bad", query.Replace("orders", ""), WorkspaceScope()), "FILE_QUERY_INVALID");
        await Reject(Request(type, "extra", query.Replace("{\"tableId\"", "{\"limit\":1,\"tableId\""), WorkspaceScope()),
            "FILE_QUERY_INVALID");
        Assert.HasCount(1, calls);
        foreach (string invalid in new[]
        {
            receipt.Replace("orders", "elsewhere"), receipt.Replace("selection-2", " "),
            """{"tableId":"orders","version":1}""", """{"tableId":"orders","version":"selection-2","items":[]}""",
        })
        {
            result = invalid;
            await Reject(valid, "DOCUMENT_LIST_INVALID");
        }
        using var older = Adapter(directory.Path, gateway, ["fileHistory.queryUnlinkedRecords"]);
        controller.SetWorkspace(older);
        int previous = calls.Count;
        await Reject(valid, "DOCUMENT_LIST_UNAVAILABLE");
        Assert.HasCount(previous, calls);
    }

    private const string WholeTableScope = """{"tableId":"orders","keyword":"","filters":[]}""";

    private static RoutedWebRequest RecordFilesRequest(
        string scope, string? cursor = null, string? referenceState = null)
        => Request("document.listRequested", "record-files", $$$"""
        {
          "authority":"workspace","scope":{"kind":"global"},
          "query":{
            "folder":"reports","logic":"or","filters":[{"field":"extension","operator":"eq","value":"txt"}],
            "sort":[],"limit":1,"cursor":{{{JsonSerializer.Serialize(cursor)}}},
            "recordScope":{{{scope}}},"referenceState":{{{JsonSerializer.Serialize(referenceState)}}}
          }
        }
        """);

    [TestMethod]
    public async Task RecordFilesKeepTheTableExpressionAndReturnWholeScopeCountsOnContinuation()
    {
        using var directory = new TemporaryDirectory();
        const string version = """
            {"records":{"schema":"v1","data":9007199254740993},"related":{"places":{"schema":"v2","data":7}},"links":4}
            """;
        var summary = new { matchedRecords = 504, linkedRecords = 3, documentCount = 5, version };
        JsonElement sent = default;
        using var handler = new RecordingHandler(request =>
        {
            using var body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            sent = body.RootElement.Clone();
            return RpcSuccess(sent, $$"""
            {"documents":[{{FileDocumentSummary("reports/receipt.txt", 2)}}],"nextCursor":null,
             "topologyRevision":12,"recordSummary":{{JsonSerializer.Serialize(summary)}} }
            """);
        });
        using var gateway = Gateway(handler);
        using var adapter = Adapter(directory.Path, gateway, [WorkspaceDocumentOsAdapter.QueryRecordDocumentsMethod]);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);

        var request = RecordFilesRequest("""
            {"tableId":"orders","keyword":"交接","filters":[{"groupLogic":"OR","filters":[
              {"field":"owner","operator":"eq","value":"陈工"},
              {"field":"stage","operator":"in","value":["审核","归档"]},
              {"field":"source.number","operator":"in","value":[9007199254740993,1.0000000000000001]}]}]}
            """, "next-page");
        await controller.DispatchAsync(request);

        var reply = sink.Replies.Single();
        Assert.AreEqual("document.listLoaded", reply.Type);
        Assert.AreEqual("fileHistory.queryRecordDocuments", sent.GetProperty("method").GetString());
        Assert.IsTrue(JsonElement.DeepEquals(request.Payload.GetProperty("query"), sent.GetProperty("params")));
        var web = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        JsonElement payload = JsonSerializer.SerializeToElement(reply.Payload, web);
        Assert.IsTrue(JsonElement.DeepEquals(
            JsonSerializer.SerializeToElement(summary), payload.GetProperty("recordSummary")));
        var entry = ((DocumentListPayload)reply.Payload!).Entries.Single();
        Assert.AreEqual(DocumentId.ToString("D"), entry.DocumentId);
        Assert.AreEqual("missing", entry.Availability);
        Assert.IsFalse(entry.Capabilities.Contains("open"));
    }

    [TestMethod]
    [DataRow(false, "DOCUMENT_LIST_UNAVAILABLE")]
    [DataRow(true, "file_history.cursor_stale")]
    [DataRow(true, "file_history.references_unavailable")]
    public async Task RecordFilesNeverFallBackToTheOrdinaryList(bool supported, string expectedCode)
    {
        using var directory = new TemporaryDirectory();
        var calls = new List<string>();
        using var handler = new RecordingHandler(request =>
        {
            using var body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            var root = body.RootElement;
            calls.Add(root.GetProperty("method").GetString()!);
            return Json(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = root.GetProperty("id").GetString(), wire = root.GetProperty("wire"),
                error = new { code = expectedCode, message = "fixture error", retryable = false },
            }));
        });
        using var gateway = Gateway(handler);
        var methods = new List<string> { WorkspaceDocumentOsAdapter.QueryDocumentsMethod };
        if (supported)
            methods.Add(WorkspaceDocumentOsAdapter.QueryRecordDocumentsMethod);
        using var adapter = Adapter(directory.Path, gateway, methods);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);

        await controller.DispatchAsync(RecordFilesRequest(WholeTableScope, "next-page"));

        var failure = sink.Replies.Single();
        Assert.AreEqual("operation.failed", failure.Type);
        Assert.AreEqual(expectedCode, JsonSerializer.SerializeToElement(failure.Payload).GetProperty("code").GetString());
        if (supported)
            Assert.AreEqual("fileHistory.queryRecordDocuments", calls.Single());
        else
            Assert.IsEmpty(calls);
    }

    [TestMethod]
    public async Task InvalidRecordScopesNeverReachTheGateway()
    {
        using var directory = new TemporaryDirectory();
        int calls = 0;
        using var handler = new RecordingHandler(_ =>
        {
            calls++;
            throw new InvalidOperationException();
        });
        using var gateway = Gateway(handler);
        using var adapter = Adapter(directory.Path, gateway, [WorkspaceDocumentOsAdapter.QueryRecordDocumentsMethod]);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        foreach (var request in new[]
        {
            RecordFilesRequest("null"),
            RecordFilesRequest("""{"tableId":" ","keyword":"","filters":[]}"""),
            RecordFilesRequest("""{"tableId":"orders","filters":[]}"""),
            RecordFilesRequest("""{"tableId":"orders","keyword":null,"filters":[]}"""),
            RecordFilesRequest("""{"tableId":"orders","keyword":""}"""),
            RecordFilesRequest("""{"tableId":"orders","keyword":"","filters":null}"""),
            RecordFilesRequest("""{"tableId":"orders","keyword":"","filters":[42]}"""),
            RecordFilesRequest("""{"tableId":"orders","keyword":"","filters":[],"limit":500}"""),
            RecordFilesRequest(WholeTableScope, referenceState: "linked"),
            Request("document.listRequested", "reference-first", """
                {"authority":"workspace","scope":{"kind":"global"},"query":{
                  "referenceState":"unlinked","recordScope":{"tableId":"orders","keyword":"","filters":[]},
                  "logic":"and","filters":[],"sort":[],"limit":1,"cursor":null}}
                """),
        })
        {
            await controller.DispatchAsync(request);
            string invalid = request.Payload.GetRawText();
            var failure = sink.Replies.Last();
            Assert.AreEqual("operation.failed", failure.Type, invalid);
            Assert.AreEqual("FILE_QUERY_INVALID",
                JsonSerializer.SerializeToElement(failure.Payload).GetProperty("code").GetString(), invalid);
        }
        Assert.AreEqual(0, calls);
    }

    [TestMethod]
    public async Task RecordSummaryIsMandatoryOnlyForScopedQueriesAndMustAgreeWithThePage()
    {
        using var directory = new TemporaryDirectory();
        string result = "";
        using var handler = new RecordingHandler(request =>
        {
            using var body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            return RpcSuccess(body.RootElement, result);
        });
        using var gateway = Gateway(handler);
        using var adapter = Adapter(directory.Path, gateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod, WorkspaceDocumentOsAdapter.QueryRecordDocumentsMethod]);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);

        static string Page(string summary, string documents = "")
            => $$"""{"documents":[{{documents}}],"nextCursor":null,"topologyRevision":4,"recordSummary":{{summary}} }""";
        const string noLinks = """{"matchedRecords":4,"linkedRecords":0,"documentCount":0,"version":"v1"}""";
        result = Page(noLinks);
        await controller.DispatchAsync(RecordFilesRequest(WholeTableScope));
        Assert.AreEqual("document.listLoaded", sink.Replies.Single().Type);
        var page = (DocumentListPayload)sink.Replies.Single().Payload!;
        Assert.AreEqual(new DocumentRecordSummary(4, 0, 0, "v1"), page.RecordSummary);
        Assert.IsEmpty(page.Entries);

        async Task ExpectInvalid(RoutedWebRequest request)
        {
            await controller.DispatchAsync(request);
            var failure = sink.Replies.Last();
            Assert.AreEqual("operation.failed", failure.Type, result);
            Assert.AreEqual("DOCUMENT_LIST_INVALID",
                JsonSerializer.SerializeToElement(failure.Payload).GetProperty("code").GetString(), result);
        }

        await ExpectInvalid(Request("document.listRequested", "global",
            """{"authority":"workspace","scope":{"kind":"global"}}"""));
        result = DocumentQueryResult("");
        await ExpectInvalid(RecordFilesRequest(WholeTableScope, "next-page"));
        result = Page(noLinks, FileDocumentSummary("reports/receipt.txt", 2));
        await ExpectInvalid(RecordFilesRequest(WholeTableScope));
        foreach (string invalid in new[]
        {
            "null",
            """{"matchedRecords":4,"linkedRecords":0,"version":"v1"}""",
            """{"matchedRecords":4,"linkedRecords":0,"documentCount":0}""",
            """{"matchedRecords":4,"linkedRecords":0,"documentCount":0,"version":""}""",
            """{"matchedRecords":4,"linkedRecords":0,"documentCount":0,"version":"  "}""",
            """{"matchedRecords":4,"linkedRecords":0,"documentCount":0,"version":5}""",
            """{"matchedRecords":4,"linkedRecords":0,"documentCount":0,"version":"v1","extra":0}""",
            """{"matchedRecords":-1,"linkedRecords":0,"documentCount":0,"version":"v1"}""",
            """{"matchedRecords":4,"linkedRecords":0.5,"documentCount":1,"version":"v1"}""",
            """{"matchedRecords":4,"linkedRecords":1,"documentCount":"1","version":"v1"}""",
            """{"matchedRecords":1,"linkedRecords":2,"documentCount":1,"version":"v1"}""",
            """{"matchedRecords":4,"linkedRecords":0,"documentCount":1,"version":"v1"}""",
            """{"matchedRecords":4,"linkedRecords":1,"documentCount":0,"version":"v1"}""",
        })
        {
            result = Page(invalid);
            await ExpectInvalid(RecordFilesRequest(WholeTableScope));
        }
    }

    [TestMethod]
    public async Task ListedDocumentActionsRecheckBothTheFileAndTheIssuedHandle()
    {
        using var directory = new TemporaryDirectory();
        string file = Path.Combine(Directory.CreateDirectory(Path.Combine(directory.Path, "files")).FullName, "notes.txt");
        File.WriteAllText(file, "fixture notes");
        using var handler = new RecordingHandler(request =>
        {
            using var body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            return RpcSuccess(body.RootElement, DocumentQueryResult(FileDocumentSummary("notes.txt", 3)));
        });
        using var gateway = Gateway(handler);
        var actions = new RecordingDocumentActions();
        using var adapter = Adapter(directory.Path, gateway, [WorkspaceDocumentOsAdapter.QueryDocumentsMethod], actions: actions);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        await controller.DispatchAsync(Request("document.listRequested", "list", """{"authority":"workspace","scope":{"kind":"global"}}"""));
        var entry = ((DocumentListPayload)sink.Replies.Single().Payload!).Entries.Single();
        string payload = JsonSerializer.Serialize(new { entryHandle = entry.EntryHandle });

        await controller.DispatchAsync(Request("document.openRequested", "open", payload));
        await controller.DispatchAsync(Request("document.revealRequested", "reveal", payload));
        CollectionAssert.AreEqual(new[] { ("open", file), ("reveal", file) }, actions.Executed);
        Assert.AreEqual("document.actionCompleted", sink.Replies.Last().Type);
        Assert.AreEqual("reveal", JsonSerializer.SerializeToElement(sink.Replies.Last().Payload).GetProperty("action").GetString());

        await controller.DispatchAsync(Request("document.previewRequested", "preview", payload));
        Assert.AreEqual("DOCUMENT_CAPABILITY_DENIED", JsonSerializer.SerializeToElement(sink.Replies.Last().Payload).GetProperty("code").GetString());
        File.Delete(file);
        await controller.DispatchAsync(Request("document.openRequested", "removed", payload));
        Assert.AreEqual("DOCUMENT_MISSING", JsonSerializer.SerializeToElement(sink.Replies.Last().Payload).GetProperty("code").GetString());
        File.WriteAllText(file, "replacement notes");
        controller.RotateCapabilityEpoch();
        await controller.DispatchAsync(Request("document.openRequested", "retired", payload));
        Assert.AreEqual("DOCUMENT_HANDLE_INVALID", JsonSerializer.SerializeToElement(sink.Replies.Last().Payload).GetProperty("code").GetString());
        Assert.HasCount(2, actions.Executed);
    }

    private sealed class RecordingDocumentActions : ILocalDocumentActions
    {
        public List<(string Action, string Path)> Executed { get; } = [];
        public void Open(string fullPath) => Executed.Add(("open", fullPath));
        public void OpenWith(string fullPath) => Open(fullPath);
        public void Reveal(string fullPath) => Executed.Add(("reveal", fullPath));
    }

    [TestMethod]
    public async Task ClosedComparisonCanBeClosedAgainAndItsPageIsReportedExpired()
    {
        using var directory = new TemporaryDirectory();
        using var handler = new RecordingHandler(_ => throw new AssertFailedException("An expired comparison must not fetch data."));
        using var gateway = Gateway(handler);
        using var adapter = Adapter(directory.Path, gateway, [], new FakeEpochLeaseSource(),
            new InspectingDiffEngine(), Path.Combine(directory.Path, "diff"));
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        var sessionId = Guid.NewGuid();
        string closePayload = JsonSerializer.Serialize(new { sessionId });
        await controller.DispatchAsync(Request("document.diffCloseRequested", "closed", closePayload));
        await controller.DispatchAsync(Request("document.diffCloseRequested", "closed-again", closePayload));
        await controller.DispatchAsync(Request("document.diffPageRequested", "page", JsonSerializer.Serialize(
            new { sessionId, cursor = (string?)null, limit = 10 })));

        CollectionAssert.AreEqual(
            new[] { "document.diffCloseCompleted", "document.diffCloseCompleted", "document.diffPageCompleted" },
            sink.Replies.Select(reply => reply.Type).ToArray());
        var page = (DocumentDiffChangePageResult)sink.Replies.Last().Payload!;
        Assert.AreEqual(DocumentDiffPageFailure.SessionExpired, page.Failure);
        Assert.IsNull(page.Page);
    }

    [TestMethod]
    public async Task ExportRequiresAnExactPayloadAndNeverReportsARetiredSessionAsExported()
    {
        using var directory = new TemporaryDirectory();
        using var handler = new RecordingHandler(_ => throw new AssertFailedException("An export must not fetch data."));
        using var gateway = Gateway(handler);
        var picker = new RecordingPicker { Selected = directory.Path };
        using var adapter = Adapter(directory.Path, gateway, [], new FakeEpochLeaseSource(),
            new InspectingDiffEngine(), Path.Combine(directory.Path, "diff"), picker);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        var sessionId = Guid.NewGuid();

        // Malformed payloads are rejected before any picker or session is touched.
        await controller.DispatchAsync(Request("document.diffExportRequested", "extra",
            JsonSerializer.Serialize(new { sessionId, format = "html", path = directory.Path })));
        await controller.DispatchAsync(Request("document.diffExportRequested", "format",
            JsonSerializer.Serialize(new { sessionId, format = "pdf" })));
        await controller.DispatchAsync(Request("document.diffExportRequested", "zero",
            JsonSerializer.Serialize(new { sessionId = Guid.Empty, format = "html" })));
        CollectionAssert.AreEqual(
            new[] { "BAD_PAYLOAD", "BAD_PAYLOAD", "BAD_PAYLOAD" },
            sink.Replies.Select(reply => JsonSerializer.SerializeToElement(reply.Payload).GetProperty("code").GetString()).ToArray());
        Assert.IsTrue(picker.Last == default);

        // An unknown or closed session fails as stale without a picker and without a report.
        await controller.DispatchAsync(Request("document.diffExportRequested", "expired",
            JsonSerializer.Serialize(new { sessionId, format = "html" })));
        Assert.AreEqual("operation.failed", sink.Replies.Last().Type);
        Assert.AreEqual("DOCUMENT_DIFF_EXPORT_STALE",
            JsonSerializer.SerializeToElement(sink.Replies.Last().Payload).GetProperty("code").GetString());
        Assert.IsTrue(picker.Last == default);
        Assert.IsEmpty(Directory.GetFiles(directory.Path, "*", SearchOption.AllDirectories));

        // Without a diff coordinator the adapter never claims export support.
        using var bare = Adapter(directory.Path, gateway, []);
        controller.SetWorkspace(bare);
        await controller.DispatchAsync(Request("document.diffExportRequested", "unavailable",
            JsonSerializer.Serialize(new { sessionId, format = "html" })));
        Assert.AreEqual("DOCUMENT_DIFF_EXPORT_UNAVAILABLE",
            JsonSerializer.SerializeToElement(sink.Replies.Last().Payload).GetProperty("code").GetString());
        Assert.IsEmpty(sink.Replies.Where(reply => reply.Type == "document.diffExportCompleted"));
    }

    [TestMethod]
    public async Task DocumentListJoinsTheReplacementWorkspaceGenerationAfterTransportFailure()
    {
        using var directory = new TemporaryDirectory();
        string workspaceRoot = Path.Combine(directory.Path, "workspace");
        Directory.CreateDirectory(Path.Combine(workspaceRoot, "files"));
        var started = new TaskCompletionSource<bool>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource<bool>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var staleHandler = new AsyncRecordingHandler(async (_, cancellationToken) =>
        {
            started.TrySetResult(true);
            await release.Task.WaitAsync(cancellationToken);
            throw new HttpRequestException("retired sidecar generation");
        });
        int intermediateCalls = 0;
        var intermediateHandler = new RecordingHandler(_ =>
        {
            intermediateCalls++;
            throw new AssertFailedException("an obsolete intermediate generation was used");
        });
        int replacementCalls = 0;
        var replacementHandler = new RecordingHandler(request =>
        {
            replacementCalls++;
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            return RpcSuccess(
                body.RootElement,
                "{\"documents\":[],\"nextCursor\":null,\"topologyRevision\":0}");
        });
        using WorkspaceV2HttpGateway staleGateway = Gateway(staleHandler);
        using WorkspaceV2HttpGateway intermediateGateway = Gateway(intermediateHandler);
        using WorkspaceV2HttpGateway replacementGateway = Gateway(replacementHandler);
        using WorkspaceDocumentOsAdapter stale = Adapter(
            workspaceRoot,
            staleGateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod]);
        using WorkspaceDocumentOsAdapter intermediate = Adapter(
            workspaceRoot,
            intermediateGateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod]);
        using WorkspaceDocumentOsAdapter replacement = Adapter(
            workspaceRoot,
            replacementGateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod]);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(
            sink,
            TimeSpan.FromSeconds(1));
        controller.SetWorkspace(stale);
        Task pending = controller.DispatchAsync(Request(
            "document.listRequested",
            "list-after-recovery",
            """
            {
              "authority":"workspace",
              "scope":{"kind":"global"}
            }
            """,
            WorkspaceScope()));
        await started.Task.WaitAsync(TimeSpan.FromSeconds(2));

        controller.SetWorkspace(intermediate);
        controller.SetWorkspace(replacement);
        release.TrySetResult(true);
        await pending;

        FakeWebReplySink.Reply? loaded = await sink.WaitForAsync(
            "document.listLoaded");
        Assert.IsNotNull(loaded);
        Assert.AreEqual("list-after-recovery", loaded.RequestId);
        Assert.AreEqual(0, intermediateCalls);
        Assert.AreEqual(1, replacementCalls);
        Assert.IsFalse(sink.Replies.Any(reply => reply.Type == "operation.failed"));
    }

    [TestMethod]
    public async Task DocumentListJoinsOneReplacementGenerationWithoutWaitingForAnother()
    {
        using var directory = new TemporaryDirectory();
        string workspaceRoot = Path.Combine(directory.Path, "workspace");
        Directory.CreateDirectory(Path.Combine(workspaceRoot, "files"));
        var started = new TaskCompletionSource<bool>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var staleHandler = new AsyncRecordingHandler((_, _) =>
        {
            started.TrySetResult(true);
            return Task.FromException<HttpResponseMessage>(
                new HttpRequestException("retired sidecar generation"));
        });
        var replacementHandler = new RecordingHandler(request =>
        {
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            return RpcSuccess(
                body.RootElement,
                "{\"documents\":[],\"nextCursor\":null,\"topologyRevision\":0}");
        });
        using WorkspaceV2HttpGateway staleGateway = Gateway(staleHandler);
        using WorkspaceV2HttpGateway replacementGateway = Gateway(replacementHandler);
        using WorkspaceDocumentOsAdapter stale = Adapter(
            workspaceRoot,
            staleGateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod]);
        using WorkspaceDocumentOsAdapter replacement = Adapter(
            workspaceRoot,
            replacementGateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod]);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(
            sink,
            TimeSpan.FromMilliseconds(250));
        controller.SetWorkspace(stale);
        Task pending = controller.DispatchAsync(Request(
            "document.listRequested",
            "list-after-one-replacement",
            """
            {
              "authority":"workspace",
              "scope":{"kind":"global"}
            }
            """,
            WorkspaceScope()));
        await started.Task.WaitAsync(TimeSpan.FromSeconds(2));

        controller.SetWorkspace(replacement);
        await pending;

        Assert.IsNotNull(await sink.WaitForAsync("document.listLoaded"));
        Assert.IsFalse(sink.Replies.Any(reply => reply.Type == "operation.failed"));
    }

    [TestMethod]
    public async Task DocumentListRetriesOnlyOneReplacementGeneration()
    {
        using var directory = new TemporaryDirectory();
        string workspaceRoot = Path.Combine(directory.Path, "workspace");
        Directory.CreateDirectory(Path.Combine(workspaceRoot, "files"));
        var initialStarted = new TaskCompletionSource<bool>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var replacementStarted = new TaskCompletionSource<bool>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseReplacement = new TaskCompletionSource<bool>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var initialHandler = new AsyncRecordingHandler((_, _) =>
        {
            initialStarted.TrySetResult(true);
            return Task.FromException<HttpResponseMessage>(
                new HttpRequestException("retired sidecar generation"));
        });
        int replacementCalls = 0;
        var replacementHandler = new AsyncRecordingHandler(async (_, cancellationToken) =>
        {
            replacementCalls++;
            replacementStarted.TrySetResult(true);
            await releaseReplacement.Task.WaitAsync(cancellationToken);
            throw new HttpRequestException("replacement generation is unavailable");
        });
        int laterCalls = 0;
        var laterHandler = new RecordingHandler(request =>
        {
            laterCalls++;
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            return RpcSuccess(
                body.RootElement,
                "{\"documents\":[],\"nextCursor\":null,\"topologyRevision\":0}");
        });
        using WorkspaceV2HttpGateway initialGateway = Gateway(initialHandler);
        using WorkspaceV2HttpGateway replacementGateway = Gateway(replacementHandler);
        using WorkspaceV2HttpGateway laterGateway = Gateway(laterHandler);
        using WorkspaceDocumentOsAdapter initial = Adapter(
            workspaceRoot,
            initialGateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod]);
        using WorkspaceDocumentOsAdapter replacement = Adapter(
            workspaceRoot,
            replacementGateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod]);
        using WorkspaceDocumentOsAdapter later = Adapter(
            workspaceRoot,
            laterGateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod]);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(
            sink,
            TimeSpan.FromSeconds(1));
        controller.SetWorkspace(initial);
        Task pending = controller.DispatchAsync(Request(
            "document.listRequested",
            "list-with-one-retry",
            """
            {
              "authority":"workspace",
              "scope":{"kind":"global"}
            }
            """,
            WorkspaceScope()));
        await initialStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));

        controller.SetWorkspace(replacement);
        await replacementStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));
        controller.SetWorkspace(later);
        releaseReplacement.TrySetResult(true);
        await pending;

        FakeWebReplySink.Reply? failed = await sink.WaitForFailedAsync();
        Assert.IsNotNull(failed);
        Assert.AreEqual("BACKEND_UNAVAILABLE", ((dynamic)failed.Payload!).code);
        Assert.AreEqual(1, replacementCalls);
        Assert.AreEqual(0, laterCalls);
        Assert.IsFalse(sink.Replies.Any(reply => reply.Type == "document.listLoaded"));
    }

    [TestMethod]
    public async Task DocumentListPreservesTheSafeWorkspaceUnavailableCode()
    {
        using var adapter = new WorkspaceDocumentOsAdapter(
            () => null,
            new DocumentCapabilityStore(),
            new NoopActions(),
            new NoopPreview(),
            new NoopPicker());
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);

        await controller.DispatchAsync(Request(
            "document.listRequested",
            "list-without-binding",
            """
            {
              "authority":"workspace",
              "scope":{"kind":"global"}
            }
            """,
            WorkspaceScope()));

        FakeWebReplySink.Reply? failed = await sink.WaitForFailedAsync();
        Assert.IsNotNull(failed);
        Assert.AreEqual(
            "DOCUMENT_WORKSPACE_UNAVAILABLE",
            ((dynamic)failed.Payload!).code);
    }

    [TestMethod]
    public async Task DocumentListDoesNotRecoverAcrossWorkspaceSessions()
    {
        using var directory = new TemporaryDirectory();
        string workspaceRoot = Path.Combine(directory.Path, "workspace");
        Directory.CreateDirectory(Path.Combine(workspaceRoot, "files"));
        var started = new TaskCompletionSource<bool>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource<bool>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var staleHandler = new AsyncRecordingHandler(async (_, cancellationToken) =>
        {
            started.TrySetResult(true);
            await release.Task.WaitAsync(cancellationToken);
            throw new HttpRequestException("retired sidecar generation");
        });
        int replacementCalls = 0;
        var replacementHandler = new RecordingHandler(_ =>
        {
            replacementCalls++;
            throw new AssertFailedException("a stale request crossed workspace sessions");
        });
        using WorkspaceV2HttpGateway staleGateway = Gateway(staleHandler);
        using WorkspaceV2HttpGateway replacementGateway = Gateway(replacementHandler);
        using WorkspaceDocumentOsAdapter stale = Adapter(
            workspaceRoot,
            staleGateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod]);
        Guid otherWorkspaceId = Guid.Parse(
            "99999999-9999-4999-8999-999999999999");
        var otherBinding = new WorkspaceDocumentBinding(
            otherWorkspaceId,
            8,
            true,
            workspaceRoot,
            replacementGateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod]);
        using var replacement = new WorkspaceDocumentOsAdapter(
            () => otherBinding,
            new DocumentCapabilityStore(),
            new NoopActions(),
            new NoopPreview(),
            new NoopPicker());
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(
            sink,
            TimeSpan.FromSeconds(1));
        controller.SetWorkspace(stale);
        Task pending = controller.DispatchAsync(Request(
            "document.listRequested",
            "list-across-session",
            """
            {
              "authority":"workspace",
              "scope":{"kind":"global"}
            }
            """,
            WorkspaceScope()));
        await started.Task.WaitAsync(TimeSpan.FromSeconds(2));

        controller.SetWorkspace(replacement);
        release.TrySetResult(true);
        await pending;

        FakeWebReplySink.Reply? failed = await sink.WaitForFailedAsync();
        Assert.IsNotNull(failed);
        Assert.AreEqual("DOCUMENT_SESSION_STALE", ((dynamic)failed.Payload!).code);
        Assert.AreEqual(0, replacementCalls);
    }

    private const string DiffOperationId =
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    private const string BeforeHash =
        "sha256:6db7d803e74f1ffa7d8f5adc0bf95b3e15bf4c8373fffadf546227cc6c6742cb";
    private const string AfterHash =
        "sha256:f39592393ef0859cb196a52693d2cea00fb2df784b3c04ae54aa7cadb8e562f8";
    private static readonly Guid WorkspaceId =
        Guid.Parse("11111111-1111-4111-8111-111111111111");
    private static readonly Guid DocumentId =
        Guid.Parse("22222222-2222-4222-8222-222222222222");
    private static readonly Guid RevisionId =
        Guid.Parse("33333333-3333-4333-8333-333333333333");

    [TestMethod]
    public void DiffCoordinatorMapsThePublicFileHistoryStaleCode()
    {
        Assert.AreEqual(
            "stale",
            WorkspaceDocumentDiffCoordinator.MapSidecarFailure(
                "filehistory.effective_revision_stale"));
        Assert.AreEqual(
            "io",
            WorkspaceDocumentDiffCoordinator.MapSidecarFailure(
                "workspace.internal_failed"));
    }

    [TestMethod]
    public void CanonicalRelativePathIsResolvedFromFilesRoot()
    {
        string root = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N"));

        string resolved = WorkspaceDocumentOsAdapter.ResolveWorkspacePath(
            root,
            "reports/q3.txt");

        Assert.AreEqual(
            Path.GetFullPath(Path.Combine(root, "files", "reports", "q3.txt")),
            resolved);
        Assert.ThrowsExactly<DocumentFileOperationException>(() =>
            WorkspaceDocumentOsAdapter.ResolveWorkspacePath(root, "../escape.txt"));
        Assert.ThrowsExactly<DocumentFileOperationException>(() =>
            WorkspaceDocumentOsAdapter.ResolveWorkspacePath(
                root,
                Path.GetFullPath(Path.Combine(root, "absolute.txt"))));
    }

    [TestMethod]
    [DataRow(true)]
    [DataRow(false)]
    public async Task RelinkingAMissingDocumentBindsSelectionToListedRevision(bool matchingResponse)
    {
        using var directory = new TemporaryDirectory();
        string replacement = Path.Combine(directory.Path, "replacement.txt");
        await File.WriteAllTextAsync(replacement, "restored content");
        int relinks = 0;
        using var handler = new RecordingHandler(request =>
        {
            using var body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            var rpc = body.RootElement;
            if (rpc.GetProperty("method").GetString() == WorkspaceDocumentOsAdapter.QueryDocumentsMethod)
                return RpcSuccess(rpc, DocumentQueryResult(FileDocumentSummary("lost.txt", 3)));
            Assert.AreEqual(WorkspaceDocumentOsAdapter.RelinkDocumentMethod, rpc.GetProperty("method").GetString());
            var parameters = rpc.GetProperty("params");
            Assert.AreEqual(DocumentId, parameters.GetProperty("documentId").GetGuid());
            Assert.AreEqual(RevisionId, parameters.GetProperty("expectedEffectiveRevisionId").GetGuid());
            using var grant = JsonDocument.Parse(DecodeGrant(request));
            Assert.AreEqual("file-relink", grant.RootElement.GetProperty("purpose").GetString());
            Assert.AreEqual(replacement, grant.RootElement.GetProperty("path").GetString());
            relinks++;
            return RpcSuccess(rpc, FileDocument(matchingResponse ? "lost.txt" : "other.txt", 4));
        });
        using var gateway = Gateway(handler);
        var picker = new RecordingPicker();
        using var adapter = Adapter(directory.Path, gateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod, WorkspaceDocumentOsAdapter.RelinkDocumentMethod],
            picker: picker);
        var missing = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries.Single();

        var cancelled = await adapter.RelinkFromPickerAsync(missing.EntryHandle, CancellationToken.None);

        Assert.IsNull(cancelled);
        Assert.AreEqual((DocumentFilePickPurpose.RelinkMissing, "lost.txt"), picker.Last);
        Assert.AreEqual(0, relinks);
        picker.Selected = replacement;
        if (matchingResponse)
        {
            var result = await adapter.RelinkFromPickerAsync(missing.EntryHandle, CancellationToken.None);
            Assert.IsNotNull(result);
            Assert.AreEqual(DocumentId, result.DocumentId);
            Assert.AreEqual(WorkspaceId, result.WorkspaceId);
        }
        else
        {
            var error = await Assert.ThrowsExactlyAsync<DocumentFileOperationException>(() =>
                adapter.RelinkFromPickerAsync(missing.EntryHandle, CancellationToken.None));
            Assert.AreEqual("DOCUMENT_MUTATION_INVALID", error.Code);
        }
        Assert.AreEqual(1, relinks);
    }

    [TestMethod]
    [DataRow(true, "report.txt", "text/plain")]
    [DataRow(false, "report.txt", "text/plain")]
    [DataRow(true, "report.JSON", "application/json")]
    [DataRow(false, "report.md", "text/markdown")]
    [DataRow(true, "report.unknown", "application/octet-stream")]
    public async Task ImportUsesOneShotSidecarGrantAndNeverCopiesInDesktop(bool usePicker, string name, string expectedMime)
    {
        using var directory = new TemporaryDirectory();
        string workspaceRoot = Path.Combine(directory.Path, "workspace");
        string source = Path.Combine(directory.Path, name);
        Directory.CreateDirectory(Path.Combine(workspaceRoot, "files"));
        await File.WriteAllTextAsync(source, "authoritative input");
        var handler = new RecordingHandler(request =>
        {
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            JsonElement root = body.RootElement;
            Assert.AreEqual(
                WorkspaceDocumentOsAdapter.ImportDocumentMethod,
                root.GetProperty("method").GetString());
            JsonElement parameters = root.GetProperty("params");
            Assert.AreEqual(
                name,
                parameters.GetProperty("relativePath").GetString());
            Assert.AreEqual(
                expectedMime,
                parameters.GetProperty("mimeType").GetString());
            string grantId = parameters.GetProperty("pathGrant").GetString()!;
            Assert.IsTrue(grantId.StartsWith(
                "host-path-grant://",
                StringComparison.Ordinal));
            using JsonDocument grant = JsonDocument.Parse(DecodeGrant(request));
            Assert.AreEqual(grantId, grant.RootElement
                .GetProperty("grantId").GetString());
            Assert.AreEqual("file-import", grant.RootElement
                .GetProperty("purpose").GetString());
            Assert.AreEqual(
                Path.GetFullPath(source),
                grant.RootElement.GetProperty("path").GetString());
            Assert.IsFalse(File.Exists(
                Path.Combine(workspaceRoot, "files", name)));
            return RpcSuccess(root, FileDocument(name, 2));
        });
        using WorkspaceV2HttpGateway gateway = Gateway(handler);
        using WorkspaceDocumentOsAdapter adapter = Adapter(
            workspaceRoot,
            gateway,
            [WorkspaceDocumentOsAdapter.ImportDocumentMethod], picker: new RecordingPicker { Selected = source });

        WorkspaceDocumentImportResult? result = usePicker
            ? await adapter.ImportFromPickerAsync(CancellationToken.None)
            : await adapter.ImportFromHostPathAsync(source, CancellationToken.None);
        Assert.IsNotNull(result);

        Assert.AreEqual(WorkspaceId, result.WorkspaceId);
        Assert.AreEqual(name, result.RelativePath);
        Assert.IsFalse(File.Exists(
            Path.Combine(workspaceRoot, "files", name)));
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task FolderRetryKeepsCompletedFilesAndImportsCorrectedFiles(bool sourceChanged)
    {
        using var directory = new TemporaryDirectory();
        string files = Directory.CreateDirectory(Path.Combine(directory.Path, "workspace", "files")).FullName;
        string source = Directory.CreateDirectory(Path.Combine(directory.Path, "incoming")).FullName;
        string first = Path.Combine(source, "first.txt");
        string last = Path.Combine(Directory.CreateDirectory(Path.Combine(source, "nested")).FullName, "last.txt");
        await File.WriteAllTextAsync(first, "one");
        using (var large = File.Create(last)) large.SetLength(512L * 1024 * 1024 + 1);
        List<string> committed = [];
        using var handler = new RecordingHandler(request =>
        {
            using var body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            using var grant = JsonDocument.Parse(DecodeGrant(request));
            string relative = body.RootElement.GetProperty("params").GetProperty("relativePath").GetString()!;
            string target = Path.Combine(files, relative);
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Copy(grant.RootElement.GetProperty("path").GetString()!, target);
            committed.Add(relative);
            return RpcSuccess(body.RootElement, FileDocument(relative, 2));
        });
        using var gateway = Gateway(handler);
        using var adapter = Adapter(Path.GetDirectoryName(files)!, gateway, [WorkspaceDocumentOsAdapter.ImportDocumentMethod],
            picker: new RecordingPicker { Selected = source });
        async Task Import() { await foreach (var _ in adapter.ImportFolderFromPickerAsync(CancellationToken.None, "target")) { } }
        var failed = await Assert.ThrowsExactlyAsync<DocumentFileOperationException>(Import);
        Assert.AreEqual("DOCUMENT_SOURCE_TOO_LARGE", failed.Code);
        CollectionAssert.AreEqual(new[] { "target/incoming/first.txt" }, committed);
        if (sourceChanged)
        {
            DateTime timestamp = File.GetLastWriteTimeUtc(first);
            await File.WriteAllTextAsync(first, "new");
            File.SetLastWriteTimeUtc(first, timestamp);
        }
        await File.WriteAllTextAsync(last, "two");
        if (sourceChanged)
        {
            var conflict = await Assert.ThrowsExactlyAsync<DocumentFileOperationException>(Import);
            Assert.AreEqual("DOCUMENT_IMPORT_CONTENT_CHANGED", conflict.Code);
            StringAssert.Contains(conflict.Message, "target/incoming/first.txt");
        }
        else await Import();
        CollectionAssert.AreEqual(new[] { "target/incoming/first.txt", "target/incoming/nested/last.txt" }, committed);
        Assert.AreEqual("one", await File.ReadAllTextAsync(Path.Combine(files, committed[0])));
        Assert.AreEqual("two", await File.ReadAllTextAsync(Path.Combine(files, committed[1])));
    }

    [TestMethod]
    public async Task FolderRetryRecognizesPreviouslyConfirmedLogicalEmptyFolder()
    {
        using var directory = new TemporaryDirectory();
        string files = Directory.CreateDirectory(Path.Combine(directory.Path, "workspace", "files")).FullName;
        string rootFolder = Directory.CreateDirectory(Path.Combine(directory.Path, "incoming")).FullName;
        Directory.CreateDirectory(Path.Combine(rootFolder, "receipts"));
        Directory.CreateDirectory(Path.Combine(rootFolder, "drafts"));
        var completed = new List<string>();
        string? interruptedOperation = null;
        using var handler = new RecordingHandler(request =>
        {
            using var body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            var root = body.RootElement;
            Assert.AreEqual("fileHistory.organize", root.GetProperty("method").GetString());
            string folder = root.GetProperty("params").GetProperty("folder").GetString()!;
            string operation = root.GetProperty("wire").GetProperty("operationId").GetString()!;
            if (completed.Count == 1 && interruptedOperation is null)
            {
                interruptedOperation = operation;
                throw new HttpRequestException("Disconnected before creating the second logical folder.");
            }
            if (interruptedOperation is not null) Assert.AreEqual(interruptedOperation, operation);
            completed.Add(folder);
            return RpcSuccess(root, "{}");
        });
        using var gateway = Gateway(handler);
        using var adapter = Adapter(Path.GetDirectoryName(files)!, gateway, ["fileHistory.organize"],
            picker: new RecordingPicker { Selected = rootFolder });
        async Task Import() { await foreach (var _ in adapter.ImportFolderFromPickerAsync(CancellationToken.None)) { } }
        await Assert.ThrowsExactlyAsync<HttpRequestException>(Import);
        Assert.HasCount(1, completed);
        Assert.IsFalse(Directory.Exists(Path.Combine(files, completed[0])));
        await Import();
        CollectionAssert.AreEquivalent(new[] { "incoming/receipts", "incoming/drafts" }, completed);
        Assert.IsEmpty(Directory.GetFileSystemEntries(files));
    }

    [TestMethod]
    public async Task MissingUncommittedFolderItemCanReturnAfterRepeatedReceiptChecks()
    {
        using var directory = new TemporaryDirectory();
        string files = Directory.CreateDirectory(Path.Combine(directory.Path, "workspace", "files")).FullName;
        string folder = Directory.CreateDirectory(Path.Combine(directory.Path, "incoming")).FullName;
        await File.WriteAllTextAsync(Path.Combine(folder, "one.txt"), "one");
        await File.WriteAllTextAsync(Path.Combine(folder, "two.txt"), "two");
        var committed = new List<string>();
        string? interrupted = null;
        string? interruptedOperation = null;
        int probes = 0;
        using var handler = new RecordingHandler(request =>
        {
            using var body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            var root = body.RootElement;
            string relative = root.GetProperty("params").GetProperty("relativePath").GetString()!;
            string operation = root.GetProperty("wire").GetProperty("operationId").GetString()!;
            if (!request.Headers.Contains("X-VibeTable-Path-Grant"))
            {
                Assert.AreEqual(interruptedOperation, operation);
                probes++;
                return Json(JsonSerializer.Serialize(new {
                    jsonrpc = "2.0", id = root.GetProperty("id").GetString(), wire = root.GetProperty("wire"),
                    error = new { code = "workspace.path_grant_required", message = "No receipt.", retryable = false },
                }));
            }
            using var grant = JsonDocument.Parse(DecodeGrant(request));
            string source = grant.RootElement.GetProperty("path").GetString()!;
            if (committed.Count == 1 && interrupted is null)
            {
                interrupted = source;
                interruptedOperation = operation;
                throw new HttpRequestException("Connection lost before the second file committed.");
            }
            if (interrupted is not null) Assert.AreEqual(interruptedOperation, operation);
            string target = Path.Combine(files, relative);
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Copy(source, target, overwrite: false);
            committed.Add(relative);
            return RpcSuccess(root, FileDocument(relative, 2));
        });
        using var gateway = Gateway(handler);
        using var adapter = Adapter(Path.GetDirectoryName(files)!, gateway, [WorkspaceDocumentOsAdapter.ImportDocumentMethod],
            picker: new RecordingPicker { Selected = folder });
        async Task Import() { await foreach (var _ in adapter.ImportFolderFromPickerAsync(CancellationToken.None)) { } }
        await Assert.ThrowsExactlyAsync<HttpRequestException>(Import);
        Assert.HasCount(1, committed);
        string parked = Path.Combine(directory.Path, "parked.txt");
        File.Move(interrupted!, parked);
        for (int attempt = 0; attempt < 2; attempt++)
        {
            var error = await Assert.ThrowsExactlyAsync<DocumentFileOperationException>(Import);
            Assert.AreEqual("DOCUMENT_SOURCE_INVALID", error.Code);
        }
        Assert.AreEqual(2, probes);
        File.Move(parked, interrupted!);
        await Import();
        CollectionAssert.AreEquivalent(new[] { "incoming/one.txt", "incoming/two.txt" }, committed);
        Assert.AreEqual("one", await File.ReadAllTextAsync(Path.Combine(files, "incoming", "one.txt")));
        Assert.AreEqual("two", await File.ReadAllTextAsync(Path.Combine(files, "incoming", "two.txt")));
    }

    [TestMethod]
    [DataRow(false, false)]
    [DataRow(true, false)]
    [DataRow(false, true)]
    [DataRow(true, true)]
    public async Task MissingImportReplyReplaysSameItemAndGrant(bool folder, bool removeSource)
    {
        using var directory = new TemporaryDirectory();
        string files = Directory.CreateDirectory(Path.Combine(directory.Path, "workspace", "files")).FullName;
        string source = Directory.CreateDirectory(Path.Combine(directory.Path, "incoming")).FullName;
        string file = Path.Combine(source, "note.txt");
        await File.WriteAllTextAsync(file, "contents");
        if (!folder) await File.WriteAllTextAsync(Path.Combine(files, "note.txt"), "occupied");
        List<(string Operation, string Parameters)> calls = [];
        using var handler = new RecordingHandler(request =>
        {
            using var body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            bool hasGrant = request.Headers.Contains("X-VibeTable-Path-Grant");
            Assert.AreEqual(calls.Count == 0 || !removeSource, hasGrant);
            if (hasGrant)
            {
                using var grant = JsonDocument.Parse(DecodeGrant(request));
                Assert.AreEqual(file, grant.RootElement.GetProperty("path").GetString());
            }
            var parameters = body.RootElement.GetProperty("params");
            string relative = parameters.GetProperty("relativePath").GetString()!;
            calls.Add((body.RootElement.GetProperty("wire").GetProperty("operationId").GetString()!, parameters.GetRawText()));
            if (calls.Count == 1)
            {
                string target = Path.Combine(files, relative);
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                File.Copy(file, target);
                throw new HttpRequestException("Reply lost after commit.");
            }
            Assert.AreEqual(calls[0], calls[1]);
            return RpcSuccess(body.RootElement, FileDocument(relative, 2));
        });
        using var gateway = Gateway(handler);
        using var adapter = Adapter(Path.GetDirectoryName(files)!, gateway, [WorkspaceDocumentOsAdapter.ImportDocumentMethod],
            picker: new RecordingPicker { Selected = source });
        async Task Import()
        {
            if (folder) { await foreach (var _ in adapter.ImportFolderFromPickerAsync(CancellationToken.None)) { } }
            else { await adapter.PasteFilesAsync(10, [file], "", () => { }); }
        }
        await Assert.ThrowsAsync<Exception>(Import);
        if (removeSource) File.Delete(file);
        await Import();
        Assert.HasCount(2, calls);
        Assert.IsFalse(File.Exists(Path.Combine(files, "note (3).txt")));
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task PartialClipboardPasteResumesOnlyForTheSameClipboard(bool replaceClipboard)
    {
        using var directory = new TemporaryDirectory();
        string workspaceRoot = Path.Combine(directory.Path, "workspace");
        Directory.CreateDirectory(Path.Combine(workspaceRoot, "files"));
        string[] sources = ["first.txt", "last.txt"];
        sources = sources.Select(name => Path.Combine(directory.Path, name)).ToArray();
        await File.WriteAllTextAsync(sources[0], "one");
        var imported = new List<string>();
        var handler = new RecordingHandler(request =>
        {
            using var body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            var root = body.RootElement;
            string relative = root.GetProperty("params").GetProperty("relativePath").GetString()!;
            imported.Add(relative);
            return RpcSuccess(root, FileDocument(relative, 2));
        });
        using var gateway = Gateway(handler);
        using var adapter = Adapter(workspaceRoot, gateway, [WorkspaceDocumentOsAdapter.ImportDocumentMethod]);
        var error = await Assert.ThrowsExactlyAsync<DocumentFileOperationException>(() => adapter.PasteFilesAsync(10, sources, "", () => { }));
        StringAssert.Contains(error.Message, "已确认完成 1 项（first.txt）");
        StringAssert.Contains(error.Message, "剩余 1 项（last.txt）");
        await File.WriteAllTextAsync(sources[1], "two");
        int completed = await adapter.PasteFilesAsync(replaceClipboard ? 11u : 10u, sources, "", () => { });
        Assert.AreEqual(replaceClipboard ? 2 : 1, completed);
        CollectionAssert.AreEqual(replaceClipboard ? new[] { "first.txt", "first.txt", "last.txt" } : new[] { "first.txt", "last.txt" }, imported);
    }

    [TestMethod]
    public async Task ListAndImportUseTheSharedHostEpochSequenceAndReleaseEveryLease()
    {
        using var directory = new TemporaryDirectory();
        string workspaceRoot = Path.Combine(directory.Path, "workspace");
        string source = Path.Combine(directory.Path, "report.txt");
        Directory.CreateDirectory(Path.Combine(workspaceRoot, "files"));
        await File.WriteAllTextAsync(source, "authoritative input");
        var sequences = new List<ulong>();
        var handler = new RecordingHandler(request =>
        {
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            JsonElement root = body.RootElement;
            sequences.Add(root.GetProperty("wire").GetProperty("sequence").GetUInt64());
            return root.GetProperty("method").GetString() ==
                WorkspaceDocumentOsAdapter.QueryDocumentsMethod
                    ? RpcSuccess(root, "{\"documents\":[],\"nextCursor\":null,\"topologyRevision\":0}")
                    : RpcSuccess(root, FileDocument("report.txt", 2));
        });
        var epochs = new FakeEpochLeaseSource(initialSequence: 100);
        using WorkspaceV2HttpGateway gateway = Gateway(handler);
        using WorkspaceDocumentOsAdapter adapter = Adapter(
            workspaceRoot,
            gateway,
            [
                WorkspaceDocumentOsAdapter.QueryDocumentsMethod,
                WorkspaceDocumentOsAdapter.ImportDocumentMethod,
            ],
            epochs);

        await adapter.ListGlobalAsync(CancellationToken.None);
        await adapter.ImportFromHostPathAsync(source, CancellationToken.None);

        CollectionAssert.AreEqual(new ulong[] { 101, 102 }, sequences);
        Assert.AreEqual(2, epochs.LeaseCount);
        Assert.AreEqual(2, epochs.CompletedLeaseCount);
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task ConcurrentRendererReadCannotOvertakeHostImport(bool cancelMiddle)
    {
        using var directory = new TemporaryDirectory();
        string workspaceRoot = Path.Combine(directory.Path, "workspace");
        string source = Path.Combine(directory.Path, "report.txt");
        Directory.CreateDirectory(Path.Combine(workspaceRoot, "files"));
        await File.WriteAllTextAsync(source, "authoritative input");
        var entered = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        ulong highWatermark = 0;
        var handler = new AsyncRecordingHandler(async (request, token) =>
        {
            using JsonDocument body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(token));
            JsonElement root = body.RootElement;
            bool isImport = root.GetProperty("method").GetString() == WorkspaceDocumentOsAdapter.ImportDocumentMethod;
            if (isImport)
            {
                entered.TrySetResult(true);
                await release.Task.WaitAsync(token);
            }
            ulong sequence = root.GetProperty("wire").GetProperty("sequence").GetUInt64();
            // Match the Sidecar dispatcher's strict committed high-watermark.
            if (sequence <= highWatermark)
                return Json(JsonSerializer.Serialize(new
                {
                    jsonrpc = "2.0", id = root.GetProperty("id").GetString(),
                    wire = root.GetProperty("wire"),
                    error = new { code = "workspace.sequence_stale", message = "stale", retryable = false },
                }));
            highWatermark = sequence;
            return RpcSuccess(root, isImport ? FileDocument("report.txt", 2)
                : "{\"documents\":[],\"nextCursor\":null,\"topologyRevision\":0}");
        });
        var epochs = new FakeEpochLeaseSource(initialSequence: 100);
        using WorkspaceV2HttpGateway gateway = Gateway(handler);
        using WorkspaceDocumentOsAdapter adapter = Adapter(workspaceRoot, gateway,
            [WorkspaceDocumentOsAdapter.ImportDocumentMethod], epochs);
        Task<WorkspaceDocumentImportResult> import = adapter.ImportFromHostPathAsync(source, CancellationToken.None);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        JsonElement wire = JsonSerializer.SerializeToElement(new
        {
            scope = "workspace", workspaceId = WorkspaceId, sessionEpoch = 7,
            operationId = Guid.NewGuid(), sequence = 1124,
        });
        using var cancelRead = new CancellationTokenSource();
        Task<WorkspaceV2ForwardResult> read = gateway.ForwardAsync("renderer-read",
            WorkspaceDocumentOsAdapter.QueryDocumentsMethod, wire,
            JsonSerializer.SerializeToElement(new { }), null, cancelRead.Token);
        if (cancelMiddle)
        {
            cancelRead.Cancel();
            Assert.IsTrue(read.IsCanceled, "Queued cancellation must be observed before the predecessor finishes.");
            read = gateway.ForwardAsync("renderer-after-cancel",
                WorkspaceDocumentOsAdapter.QueryDocumentsMethod, wire,
                JsonSerializer.SerializeToElement(new { }), null, CancellationToken.None);
            Assert.IsFalse(read.IsCompleted, "Cancellation must not let the successor overtake the import.");
        }
        release.TrySetResult(true);
        WorkspaceDocumentImportResult imported = await import.WaitAsync(TimeSpan.FromSeconds(5));
        WorkspaceV2ForwardResult listed = await read.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.AreEqual("report.txt", imported.RelativePath);
        Assert.IsNull(listed.Error);
        Assert.AreEqual<ulong>(1124, highWatermark);
        Assert.AreEqual(1, epochs.CompletedLeaseCount);
    }

    [TestMethod]
    public async Task ListProjectsFormalVersionSeparatelyFromEffectiveUuid()
    {
        using var directory = new TemporaryDirectory();
        string workspaceRoot = Path.Combine(directory.Path, "workspace");
        string materialized = Path.Combine(
            workspaceRoot,
            "files",
            "reports",
            "q3.txt");
        Directory.CreateDirectory(Path.GetDirectoryName(materialized)!);
        await File.WriteAllTextAsync(materialized, "current leaf");
        var handler = new RecordingHandler(request =>
        {
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            JsonElement root = body.RootElement;
            return RpcSuccess(
                root,
                DocumentQueryResult(FileDocumentSummary("reports/q3.txt", 3)));
        });
        using WorkspaceV2HttpGateway gateway = Gateway(handler);
        using WorkspaceDocumentOsAdapter adapter = Adapter(
            workspaceRoot,
            gateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod]);

        DocumentListPayload result =
            await adapter.ListGlobalAsync(CancellationToken.None);

        DocumentBridgeEntry entry = result.Entries.Single();
        Assert.AreEqual("V3", entry.CurrentRevision);
        Assert.AreEqual(RevisionId.ToString("D"), entry.EffectiveRevisionId);
        Assert.AreEqual("available", entry.Availability);
        Assert.AreEqual("q3.txt", entry.DisplayName);
    }

    [STATestMethod(UseSTASynchronizationContext = true)]
    [DataRow(false, false)]
    [DataRow(true, false)]
    [DataRow(true, true)]
    public async Task QueuedListEntersTheGatewayBeforeTheNextVersionTreeRead(
        bool recover,
        bool waitForReplacement)
    {
        using var directory = new TemporaryDirectory();
        var ui = SynchronizationContext.Current;
        Assert.IsNotNull(ui);
        int uiThread = Environment.CurrentManagedThreadId;
        var timeout = TimeSpan.FromSeconds(5);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var sent = new List<ulong>();
        using var handler = new AsyncRecordingHandler(async (request, token) =>
        {
            using JsonDocument body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(token));
            JsonElement root = body.RootElement;
            ulong sequence = root.GetProperty("wire").GetProperty("sequence").GetUInt64();
            sent.Add(sequence);
            if (sent.Count == 1)
                await release.Task.WaitAsync(token);
            if (sent.Count > 1 && sequence <= sent[^2])
                return Json(JsonSerializer.Serialize(new
                {
                    jsonrpc = "2.0", id = root.GetProperty("id").GetString(),
                    wire = root.GetProperty("wire"),
                    error = new { code = "workspace.sequence_stale", message = "stale", retryable = false },
                }));
            return RpcSuccess(root, root.GetProperty("method").GetString() == "fileHistory.readTree"
                ? JsonSerializer.Serialize(new { effectiveRevisionId = RevisionId })
                : DocumentQueryResult(FileDocumentSummary("report.txt", 3)));
        });
        var epochs = new FakeEpochLeaseSource(initialSequence: 100);
        using var gateway = Gateway(handler);
        using var adapter = Adapter(directory.Path, gateway, [WorkspaceDocumentOsAdapter.QueryDocumentsMethod], epochs);
        var tree = new TaskCompletionSource<Task<WorkspaceV2ForwardResult>>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var retired = Gateway(new AsyncRecordingHandler(async (_, token) =>
        {
            // Fail inline to make DispatchAsync wait for a replacement,
            // or fail after SetWorkspace to exercise immediate recovery.
            if (!waitForReplacement)
                await release.Task.WaitAsync(token);
            throw new HttpRequestException("retired generation");
        }));
        using var previous = Adapter(directory.Path, retired, [WorkspaceDocumentOsAdapter.QueryDocumentsMethod]);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(recover ? previous : adapter);
        Task first = recover ? Task.CompletedTask : adapter.ListGlobalAsync(CancellationToken.None);
        epochs.AfterCapture = () =>
        {
            // A version-tree request arrives on the UI dispatcher just after
            // the waiting refresh gets its number. Only a worker can be
            // preempted by this message before entering the gateway.
            ui.Post(_ => tree.SetResult(gateway.ForwardAsync("read-tree", "fileHistory.readTree",
                JsonSerializer.SerializeToElement(new
                {
                    scope = "workspace", workspaceId = WorkspaceId, sessionEpoch = 7,
                    operationId = Guid.NewGuid(), sequence = 1124,
                }), JsonSerializer.SerializeToElement(new { documentId = DocumentId }),
                null, CancellationToken.None)), null);
            if (Environment.CurrentManagedThreadId != uiThread)
                tree.Task.WaitAsync(timeout).GetAwaiter().GetResult();
        };
        Task second = controller.DispatchAsync(Request("document.listRequested", "queued",
            """{"authority":"workspace","scope":{"kind":"global"}}""", WorkspaceScope()));
        Assert.IsFalse(second.IsCompleted);
        if (recover) controller.SetWorkspace(adapter);
        release.SetResult();
        await first.WaitAsync(timeout);
        WorkspaceV2ForwardResult history = await tree.Task.Unwrap().WaitAsync(timeout);
        await second.WaitAsync(timeout);
        var reply = sink.Replies.Single();
        Assert.AreEqual("document.listLoaded", reply.Type, string.Join(", ", sent));
        DocumentBridgeEntry entry = ((DocumentListPayload)reply.Payload!).Entries.Single();
        Assert.IsNull(history.Error);
        Assert.AreEqual(RevisionId, history.Result!.Value.GetProperty("effectiveRevisionId").GetGuid());
        Assert.AreEqual(RevisionId.ToString("D"), entry.EffectiveRevisionId);
        Assert.AreEqual("V3", entry.CurrentRevision);
        CollectionAssert.AreEqual(recover ? new ulong[] { 101, 1124 } : [101, 102, 1124], sent);
        Assert.AreEqual(recover ? 1 : 2, epochs.CompletedLeaseCount);
    }

    [TestMethod]
    public async Task ConcurrentFirstPagesSerializeReadAndCapabilityPublication()
    {
        using var directory = new TemporaryDirectory();
        string workspaceRoot = Path.Combine(directory.Path, "workspace");
        string materialized = Path.Combine(workspaceRoot, "files", "report.txt");
        Directory.CreateDirectory(Path.GetDirectoryName(materialized)!);
        await File.WriteAllTextAsync(materialized, "current leaf");
        int requests = 0;
        var handler = new RecordingHandler(request =>
        {
            Interlocked.Increment(ref requests);
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            return RpcSuccess(body.RootElement,
                DocumentQueryResult(FileDocumentSummary("report.txt", 1)));
        });
        using WorkspaceV2HttpGateway gateway = Gateway(handler);
        var binding = new WorkspaceDocumentBinding(WorkspaceId, 7, true,
            workspaceRoot, gateway, [WorkspaceDocumentOsAdapter.QueryDocumentsMethod]);
        using var preview = new BlockingListPreview();
        using var adapter = new WorkspaceDocumentOsAdapter(() => binding,
            new DocumentCapabilityStore(), new NoopActions(), preview, new NoopPicker());
        Task<DocumentListPayload> first = Task.Run(() => adapter.ListGlobalAsync(CancellationToken.None));
        Task<DocumentListPayload>? target = null;
        try
        {
            await preview.Started.Task.WaitAsync(TimeSpan.FromSeconds(5));
            target = adapter.ListGlobalAsync(CancellationToken.None,
                DocumentQueryInput.Default with
                {
                    Filters = [new DocumentFilterInput
                    {
                        Field = "documentId", Operator = "eq",
                        Value = JsonSerializer.SerializeToElement(DocumentId.ToString("D")),
                    }],
                    Limit = 1,
                });
            Assert.AreEqual(1, Volatile.Read(ref requests),
                "The target HTTP request must wait until the preceding list publishes its handles.");
            Assert.IsFalse(target.IsCompleted);
        }
        finally
        {
            preview.Release.TrySetResult();
            await first.WaitAsync(TimeSpan.FromSeconds(5));
        }
        DocumentListPayload firstPage = await first.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.IsNotNull(target);
        DocumentListPayload targetPage = await target.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.AreEqual(2, requests);
        adapter.Open(targetPage.Entries.Single().EntryHandle);
        DocumentCapabilityException expired = Assert.ThrowsExactly<DocumentCapabilityException>(
            () => adapter.Open(firstPage.Entries.Single().EntryHandle));
        Assert.AreEqual("DOCUMENT_HANDLE_INVALID", expired.Code);
    }

    [TestMethod]
    public async Task CancellingAQueuedListDoesNotReleaseTheActivePublication()
    {
        using var directory = new TemporaryDirectory();
        string workspaceRoot = Path.Combine(directory.Path, "workspace");
        string materialized = Path.Combine(workspaceRoot, "files", "report.txt");
        Directory.CreateDirectory(Path.GetDirectoryName(materialized)!);
        await File.WriteAllTextAsync(materialized, "current leaf");
        int requests = 0;
        var handler = new RecordingHandler(request =>
        {
            Interlocked.Increment(ref requests);
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            return RpcSuccess(body.RootElement,
                DocumentQueryResult(FileDocumentSummary("report.txt", 1)));
        });
        using WorkspaceV2HttpGateway gateway = Gateway(handler);
        var binding = new WorkspaceDocumentBinding(WorkspaceId, 7, true,
            workspaceRoot, gateway, [WorkspaceDocumentOsAdapter.QueryDocumentsMethod]);
        using var preview = new BlockingListPreview();
        using var adapter = new WorkspaceDocumentOsAdapter(() => binding,
            new DocumentCapabilityStore(), new NoopActions(), preview, new NoopPicker());
        Task<DocumentListPayload> first = Task.Run(() => adapter.ListGlobalAsync(CancellationToken.None));
        Task<DocumentListPayload>? successor = null;
        try
        {
            await preview.Started.Task.WaitAsync(TimeSpan.FromSeconds(5));
            using var cancellation = new CancellationTokenSource();
            Task<DocumentListPayload> cancelled = adapter.ListGlobalAsync(cancellation.Token);
            cancellation.Cancel();
            await Assert.ThrowsAsync<OperationCanceledException>(() => cancelled);
            successor = adapter.ListGlobalAsync(CancellationToken.None);
            Assert.AreEqual(1, Volatile.Read(ref requests));
            Assert.IsFalse(successor.IsCompleted,
                "Cancelling a waiter must not release the active list publication.");
        }
        finally
        {
            preview.Release.TrySetResult();
            await first.WaitAsync(TimeSpan.FromSeconds(5));
        }
        await first.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.IsNotNull(successor);
        DocumentListPayload page = await successor.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.AreEqual(2, requests);
        adapter.Open(page.Entries.Single().EntryHandle);
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task FailedListReleasesThePublicationGate(bool invalidResponse)
    {
        using var directory = new TemporaryDirectory();
        string workspaceRoot = Path.Combine(directory.Path, "workspace");
        string materialized = Path.Combine(workspaceRoot, "files", "report.txt");
        Directory.CreateDirectory(Path.GetDirectoryName(materialized)!);
        await File.WriteAllTextAsync(materialized, "current leaf");
        int requests = 0;
        var handler = new RecordingHandler(request =>
        {
            requests++;
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            return RpcSuccess(body.RootElement, invalidResponse && requests == 1
                ? "{}" : DocumentQueryResult(FileDocumentSummary("report.txt", 1)));
        });
        using WorkspaceV2HttpGateway gateway = Gateway(handler);
        var binding = new WorkspaceDocumentBinding(WorkspaceId, 7, true,
            workspaceRoot, gateway, [WorkspaceDocumentOsAdapter.QueryDocumentsMethod]);
        using var preview = new BlockingListPreview(failFirst: !invalidResponse);
        preview.Release.TrySetResult();
        using var adapter = new WorkspaceDocumentOsAdapter(() => binding,
            new DocumentCapabilityStore(), new NoopActions(), preview, new NoopPicker());
        Task<DocumentListPayload> failed = adapter.ListGlobalAsync(CancellationToken.None);
        if (invalidResponse)
            await Assert.ThrowsExactlyAsync<DocumentFileOperationException>(() => failed);
        else
            await Assert.ThrowsExactlyAsync<IOException>(() => failed);
        DocumentListPayload page = await adapter.ListGlobalAsync(CancellationToken.None)
            .WaitAsync(TimeSpan.FromSeconds(5));
        adapter.Open(page.Entries.Single().EntryHandle);
        Assert.AreEqual(2, requests);
    }
    [TestMethod]
    public async Task CursorPageKeepsCapabilitiesIssuedForEarlierPages()
    {
        using var directory = new TemporaryDirectory();
        string workspaceRoot = Path.Combine(directory.Path, "workspace");
        string firstPath = Path.Combine(workspaceRoot, "files", "first.txt");
        string secondPath = Path.Combine(workspaceRoot, "files", "second.txt");
        Directory.CreateDirectory(Path.GetDirectoryName(firstPath)!);
        await File.WriteAllTextAsync(firstPath, "first");
        await File.WriteAllTextAsync(secondPath, "second");
        int requests = 0;
        Guid secondDocumentId = Guid.Parse(
            "44444444-4444-4444-8444-444444444444");
        Guid secondRevisionId = Guid.Parse(
            "55555555-5555-4555-8555-555555555555");
        var handler = new RecordingHandler(request =>
        {
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            JsonElement root = body.RootElement;
            requests += 1;
            if (requests == 1)
            {
                Assert.AreEqual(
                    JsonValueKind.Null,
                    root.GetProperty("params").GetProperty("cursor").ValueKind);
                return RpcSuccess(
                    root,
                    $$"""{"documents":[{{FileDocumentSummary("first.txt", 1)}}],"nextCursor":"opaque-next","topologyRevision":4}""");
            }
            Assert.AreEqual(
                "opaque-next",
                root.GetProperty("params").GetProperty("cursor").GetString());
            string second = FileDocumentSummary("second.txt", 1)
                .Replace(DocumentId.ToString("D"), secondDocumentId.ToString("D"))
                .Replace(RevisionId.ToString("D"), secondRevisionId.ToString("D"));
            return RpcSuccess(root, DocumentQueryResult(second));
        });
        using WorkspaceV2HttpGateway gateway = Gateway(handler);
        using WorkspaceDocumentOsAdapter adapter = Adapter(
            workspaceRoot,
            gateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod]);

        DocumentListPayload first = await adapter.ListGlobalAsync(
            CancellationToken.None);
        DocumentQueryInput nextQuery = DocumentQueryInput.Default with
        {
            Cursor = first.NextCursor,
        };
        await adapter.ListGlobalAsync(CancellationToken.None, nextQuery);

        adapter.Open(first.Entries.Single().EntryHandle);
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task DiffCapabilityMaterializesThroughHostGrantAndCleansEveryFile(bool advanceDuringPage)
    {
        using var directory = new TemporaryDirectory();
        string workspaceRoot = Path.Combine(directory.Path, "workspace");
        string materialized = Path.Combine(
            workspaceRoot,
            "files",
            "reports",
            "q3.txt");
        string diffRoot = Path.Combine(directory.Path, "diff-sessions");
        Directory.CreateDirectory(Path.GetDirectoryName(materialized)!);
        await File.WriteAllTextAsync(materialized, "current leaf");
        byte[] sourceContent = await File.ReadAllBytesAsync(materialized);
        DateTime sourceLastWriteTime = File.GetLastWriteTimeUtc(materialized);
        var engine = new InspectingDiffEngine();
        var epochs = new FakeEpochLeaseSource();
        bool sourceStale = false;
        int staleAssertions = 0;
        var handler = new RecordingHandler(request =>
        {
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            JsonElement root = body.RootElement;
            string method = root.GetProperty("method").GetString()!;
            if (method == WorkspaceDocumentOsAdapter.QueryDocumentsMethod)
            {
                return RpcSuccess(
                    root,
                    DocumentQueryResult(FileDocumentSummary("reports/q3.txt", 3)));
            }
            if (method == WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod)
            {
                using JsonDocument grant = JsonDocument.Parse(DecodeGrant(request));
                string destination = grant.RootElement.GetProperty("path").GetString()!;
                Assert.AreEqual("input", Path.GetFileName(destination));
                Assert.IsTrue(File.Exists(Path.Combine(
                    Directory.GetParent(destination)!.FullName,
                    "manifest.json")));
                File.WriteAllText(
                    Path.Combine(
                        destination,
                        WorkspaceDocumentDiffCoordinator.HistoricalFileName),
                    "before");
                File.WriteAllText(
                    Path.Combine(
                        destination,
                        WorkspaceDocumentDiffCoordinator.EffectiveFileName),
                    "after");
                return RpcSuccess(
                    root,
                    $$"""
                    {
                      "documentId":"{{DocumentId:D}}",
                      "historicalRevisionId":"44444444-4444-4444-8444-444444444444",
                      "effectiveRevisionId":"{{RevisionId:D}}",
                      "historicalMimeType":"text/plain",
                      "effectiveMimeType":"text/plain",
                      "historicalContentHash":"{{BeforeHash}}",
                      "effectiveContentHash":"{{AfterHash}}"
                    }
                    """);
            }
            Assert.AreEqual(
                WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod,
                method);
            JsonElement parameters = root.GetProperty("params");
            Assert.AreEqual(
                "44444444-4444-4444-8444-444444444444",
                parameters.GetProperty("historicalRevisionId").GetString());
            Assert.AreEqual(
                BeforeHash,
                parameters.GetProperty("expectedHistoricalContentHash").GetString());
            Assert.AreEqual(
                AfterHash,
                parameters.GetProperty("expectedEffectiveContentHash").GetString());
            return RpcSuccess(
                root,
                $$"""
                {
                  "documentId":"{{DocumentId:D}}",
                  "historicalRevisionId":"44444444-4444-4444-8444-444444444444",
                  "effectiveRevisionId":"{{RevisionId:D}}",
                  "historicalContentHash":"{{BeforeHash}}",
                  "effectiveContentHash":"{{AfterHash}}",
                  "stable":{{(!sourceStale || (advanceDuringPage && staleAssertions++ == 0)).ToString().ToLowerInvariant()}}
                }
                """);
        });
        using WorkspaceV2HttpGateway gateway = Gateway(handler);
        using WorkspaceDocumentOsAdapter adapter = Adapter(
            workspaceRoot,
            gateway,
            [
                WorkspaceDocumentOsAdapter.QueryDocumentsMethod,
                WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod,
                WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod,
            ],
            epochs,
            engine,
            diffRoot);
        DocumentBridgeEntry entry = (await adapter.ListGlobalAsync(
            CancellationToken.None)).Entries.Single();

        Assert.IsTrue(entry.Capabilities.Contains("diff"));
        DocumentDiffSessionResult result = await adapter.CompareAsync(
            entry.EntryHandle,
            "44444444-4444-4444-8444-444444444444",
            RevisionId.ToString("D"),
            CancellationToken.None);

        Assert.AreEqual(DocumentDiffResultOutcome.Ready, result.Outcome);
        Assert.IsNotNull(result.Session);
        Assert.AreEqual(1, result.Session.Summary.TotalChangeGroups);
        DocumentDiffChangePageResult page = await adapter.ReadDiffPageAsync(
            new(result.Session.SessionId, null, 1), CancellationToken.None);
        Assert.AreEqual(DocumentDiffResultOutcome.Ready, page.Outcome);
        Assert.IsNotNull(page.Page);
        Assert.AreEqual(1, page.Page.Changes.Count);
        Assert.AreEqual("before\n", page.Page.Changes[0].Before!.Runs[0].Text);
        Assert.AreEqual("after\n", page.Page.Changes[0].After!.Runs[0].Text);
        var samePage = await adapter.ReadDiffPageAsync(new(result.Session.SessionId, null, 1), CancellationToken.None);
        Assert.AreEqual(page.Page.Changes[0].ChangeId, samePage.Page!.Changes[0].ChangeId);
        DocumentDiffChangePageResult invalid = await adapter.ReadDiffPageAsync(
            new(result.Session.SessionId, "not-issued", 1), CancellationToken.None);
        Assert.AreEqual(DocumentDiffPageFailure.InvalidCursor, invalid.Failure);
        sourceStale = true; // Restore/activation makes the authority's CAS assertion fail.
        var stalePage = await adapter.ReadDiffPageAsync(new(result.Session.SessionId, null, 1), CancellationToken.None);
        Assert.AreEqual(DocumentDiffPageFailure.Stale, stalePage.Failure);
        adapter.CloseDiffSession(result.Session.SessionId);
        DocumentDiffChangePageResult expired = await adapter.ReadDiffPageAsync(
            new(result.Session.SessionId, null, 1), CancellationToken.None);
        Assert.AreEqual(DocumentDiffPageFailure.SessionExpired, expired.Failure);
        Assert.AreEqual("before", engine.Before);
        Assert.AreEqual("after", engine.After);
        CollectionAssert.AreEqual(sourceContent, await File.ReadAllBytesAsync(materialized));
        Assert.AreEqual(sourceLastWriteTime, File.GetLastWriteTimeUtc(materialized));
        Assert.IsTrue(!Directory.Exists(diffRoot) ||
            Directory.GetFileSystemEntries(diffRoot).Length == 0);
        Assert.AreEqual(epochs.LeaseCount, epochs.CompletedLeaseCount);
    }

    [TestMethod]
    public async Task DiffRejectsMaterializedContentWhenRevisionHashDoesNotMatch()
    {
        using var directory = new TemporaryDirectory();
        string workspaceRoot = Path.Combine(directory.Path, "workspace");
        string materialized = Path.Combine(workspaceRoot, "files", "reports", "q3.txt");
        string diffRoot = Path.Combine(directory.Path, "diff-sessions");
        Directory.CreateDirectory(Path.GetDirectoryName(materialized)!);
        await File.WriteAllTextAsync(materialized, "current leaf");
        var engine = new InspectingDiffEngine();
        var handler = new RecordingHandler(request =>
        {
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            JsonElement root = body.RootElement;
            string method = root.GetProperty("method").GetString()!;
            if (method == WorkspaceDocumentOsAdapter.QueryDocumentsMethod)
            {
                return RpcSuccess(
                    root,
                    DocumentQueryResult(FileDocumentSummary("reports/q3.txt", 3)));
            }
            Assert.AreEqual(WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod, method);
            using JsonDocument grant = JsonDocument.Parse(DecodeGrant(request));
            string destination = grant.RootElement.GetProperty("path").GetString()!;
            File.WriteAllText(
                Path.Combine(destination, WorkspaceDocumentDiffCoordinator.HistoricalFileName),
                "tamper"); // Same byte length as "before"; length cannot establish identity.
            File.WriteAllText(
                Path.Combine(destination, WorkspaceDocumentDiffCoordinator.EffectiveFileName),
                "after");
            return RpcSuccess(
                root,
                $$"""
                {
                  "documentId":"{{DocumentId:D}}",
                  "historicalRevisionId":"44444444-4444-4444-8444-444444444444",
                  "effectiveRevisionId":"{{RevisionId:D}}",
                  "historicalMimeType":"text/plain",
                  "effectiveMimeType":"text/plain",
                  "historicalContentHash":"{{BeforeHash}}",
                  "effectiveContentHash":"{{AfterHash}}"
                }
                """);
        });
        using WorkspaceV2HttpGateway gateway = Gateway(handler);
        using WorkspaceDocumentOsAdapter adapter = Adapter(
            workspaceRoot,
            gateway,
            [
                WorkspaceDocumentOsAdapter.QueryDocumentsMethod,
                WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod,
                WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod,
            ],
            new FakeEpochLeaseSource(),
            engine,
            diffRoot);
        DocumentBridgeEntry entry = (await adapter.ListGlobalAsync(
            CancellationToken.None)).Entries.Single();

        DocumentDiffSessionResult result = await adapter.CompareAsync(
            entry.EntryHandle,
            "44444444-4444-4444-8444-444444444444",
            RevisionId.ToString("D"),
            CancellationToken.None);

        Assert.AreEqual(DocumentDiffResultOutcome.Failure, result.Outcome);
        Assert.AreEqual(DocumentDiffSessionFailure.Stale, result.Failure);
        Assert.IsNull(engine.Before);
        Assert.IsTrue(!Directory.Exists(diffRoot) ||
            Directory.GetFileSystemEntries(diffRoot).Length == 0);
    }

    [TestMethod]
    public async Task DocumentControllerCancelCooperativelyCancelsTheRunningDiffEngine()
    {
        using var directory = new TemporaryDirectory();
        string workspaceRoot = Path.Combine(directory.Path, "workspace");
        string materialized = Path.Combine(
            workspaceRoot,
            "files",
            "reports",
            "q3.txt");
        string diffRoot = Path.Combine(directory.Path, "diff-sessions");
        Directory.CreateDirectory(Path.GetDirectoryName(materialized)!);
        await File.WriteAllTextAsync(materialized, "current leaf");
        var engine = new BlockingDiffEngine();
        var handler = new RecordingHandler(request =>
        {
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            JsonElement root = body.RootElement;
            string method = root.GetProperty("method").GetString()!;
            if (method == WorkspaceDocumentOsAdapter.QueryDocumentsMethod)
            {
                return RpcSuccess(
                    root,
                    DocumentQueryResult(FileDocumentSummary("reports/q3.txt", 3)));
            }
            Assert.AreEqual(
                WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod,
                method);
            using JsonDocument grant = JsonDocument.Parse(DecodeGrant(request));
            string destination = grant.RootElement.GetProperty("path").GetString()!;
            File.WriteAllText(
                Path.Combine(destination, WorkspaceDocumentDiffCoordinator.HistoricalFileName),
                "before");
            File.WriteAllText(
                Path.Combine(destination, WorkspaceDocumentDiffCoordinator.EffectiveFileName),
                "after");
            return RpcSuccess(
                root,
                $$"""
                {
                  "documentId":"{{DocumentId:D}}",
                  "historicalRevisionId":"44444444-4444-4444-8444-444444444444",
                  "effectiveRevisionId":"{{RevisionId:D}}",
                  "historicalMimeType":"text/plain",
                  "effectiveMimeType":"text/plain",
                  "historicalContentHash":"{{BeforeHash}}",
                  "effectiveContentHash":"{{AfterHash}}"
                }
                """);
        });
        using WorkspaceV2HttpGateway gateway = Gateway(handler);
        using WorkspaceDocumentOsAdapter adapter = Adapter(
            workspaceRoot,
            gateway,
            [
                WorkspaceDocumentOsAdapter.QueryDocumentsMethod,
                WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod,
                WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod,
            ],
            new FakeEpochLeaseSource(),
            engine,
            diffRoot);
        DocumentBridgeEntry entry = (await adapter.ListGlobalAsync(
            CancellationToken.None)).Entries.Single();
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);

        Task diff = controller.DispatchAsync(Request(
            "document.diffRequested",
            "diff-1",
            $$"""
            {
              "entryHandle":"{{entry.EntryHandle}}",
              "operationId":"{{DiffOperationId}}",
              "historicalRevisionId":"44444444-4444-4444-8444-444444444444",
              "expectedEffectiveRevisionId":"{{RevisionId:D}}"
            }
            """));
        await engine.Started.Task.WaitAsync(TimeSpan.FromSeconds(2));
        await controller.DispatchAsync(Request(
            "document.diffCancelRequested",
            "cancel-1",
            $$"""
            {
              "entryHandle":"{{entry.EntryHandle}}",
              "operationId":"{{DiffOperationId}}"
            }
            """));
        await diff;

        FakeWebReplySink.Reply? cancel = await sink.WaitForAsync(
            "document.diffCancelCompleted");
        FakeWebReplySink.Reply? completed = await sink.WaitForAsync(
            "document.diffCompleted");
        Assert.IsNotNull(cancel);
        Assert.AreEqual("cancel-1", cancel.RequestId);
        Assert.IsTrue(((dynamic)cancel.Payload!).cancelled);
        Assert.IsNotNull(completed);
        Assert.AreEqual("diff-1", completed.RequestId);
        Assert.AreEqual(DocumentDiffResultOutcome.Failure, ((DocumentDiffSessionResult)completed.Payload!).Outcome);
        Assert.AreEqual(DocumentDiffSessionFailure.Cancelled, ((DocumentDiffSessionResult)completed.Payload!).Failure);
        Assert.IsTrue(engine.CancellationObserved);
        Assert.IsTrue(!Directory.Exists(diffRoot) ||
            Directory.GetFileSystemEntries(diffRoot).Length == 0);
    }

    [TestMethod]
    public async Task DocumentControllerRegistersDiffBeforeCancellation()
    {
        using var directory = new TemporaryDirectory();
        string workspaceRoot = Path.Combine(directory.Path, "workspace");
        string materialized = Path.Combine(
            workspaceRoot,
            "files",
            "reports",
            "q3.txt");
        string diffRoot = Path.Combine(directory.Path, "diff-sessions");
        Directory.CreateDirectory(Path.GetDirectoryName(materialized)!);
        await File.WriteAllTextAsync(materialized, "current leaf");
        var handler = new RecordingHandler(request =>
        {
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            JsonElement root = body.RootElement;
            string method = root.GetProperty("method").GetString()!;
            if (method == WorkspaceDocumentOsAdapter.QueryDocumentsMethod)
            {
                return RpcSuccess(
                    root,
                    DocumentQueryResult(FileDocumentSummary("reports/q3.txt", 3)));
            }
            Assert.AreEqual(
                WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod,
                method);
            using JsonDocument grant = JsonDocument.Parse(DecodeGrant(request));
            string destination = grant.RootElement.GetProperty("path").GetString()!;
            File.WriteAllText(
                Path.Combine(
                    destination,
                    WorkspaceDocumentDiffCoordinator.HistoricalFileName),
                "before");
            File.WriteAllText(
                Path.Combine(
                    destination,
                    WorkspaceDocumentDiffCoordinator.EffectiveFileName),
                "after");
            return RpcSuccess(
                root,
                $$"""
                {
                  "documentId":"{{DocumentId:D}}",
                  "historicalRevisionId":"44444444-4444-4444-8444-444444444444",
                  "effectiveRevisionId":"{{RevisionId:D}}",
                  "historicalMimeType":"text/plain",
                  "effectiveMimeType":"text/plain",
                  "historicalContentHash":"{{BeforeHash}}",
                  "effectiveContentHash":"{{AfterHash}}"
                }
                """);
        });
        using WorkspaceV2HttpGateway gateway = Gateway(handler);
        using WorkspaceDocumentOsAdapter adapter = Adapter(
            workspaceRoot,
            gateway,
            [
                WorkspaceDocumentOsAdapter.QueryDocumentsMethod,
                WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod,
                WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod,
            ],
            new FakeEpochLeaseSource(),
            new BlockingDiffEngine(),
            diffRoot);
        DocumentBridgeEntry entry = (await adapter.ListGlobalAsync(
            CancellationToken.None)).Entries.Single();
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);

        Task diff = controller.DispatchAsync(Request(
            "document.diffRequested",
            "diff-after-cancel",
            $$"""
            {
              "entryHandle":"{{entry.EntryHandle}}",
              "operationId":"{{DiffOperationId}}",
              "historicalRevisionId":"44444444-4444-4444-8444-444444444444",
              "expectedEffectiveRevisionId":"{{RevisionId:D}}"
            }
            """));
        await controller.DispatchAsync(Request(
            "document.diffCancelRequested",
            "cancel-before-registration",
            $$"""
            {
              "entryHandle":"{{entry.EntryHandle}}",
              "operationId":"{{DiffOperationId}}"
            }
            """));
        await diff;

        FakeWebReplySink.Reply? cancel = await sink.WaitForAsync(
            "document.diffCancelCompleted");
        FakeWebReplySink.Reply? completed = await sink.WaitForAsync(
            "document.diffCompleted");
        Assert.IsNotNull(cancel);
        Assert.IsTrue(((dynamic)cancel.Payload!).cancelled);
        Assert.IsNotNull(completed);
        Assert.AreEqual(
            DocumentDiffSessionFailure.Cancelled,
            ((DocumentDiffSessionResult)completed.Payload!).Failure);
        Assert.IsTrue(!Directory.Exists(diffRoot) ||
            Directory.GetFileSystemEntries(diffRoot).Length == 0);
    }

    [TestMethod]
    [DataRow("docx", false)]
    [DataRow("xlsx", false)]
    [DataRow("bin", false)]
    [DataRow("txt", true)]
    [DataRow("epoch", true)]
    public async Task PublicationCloseAndExpiryRevokeMetadataWithoutDeletingActiveReaders(string extension, bool closeDuringPublication)
    {
        using var directory = new TemporaryDirectory();
        var time = new PublicationTimeProvider();
        using var broker = new DocumentDiffArtifactBroker(directory.Path, TimeSpan.FromMinutes(1), time);
        var handler = new RecordingHandler(request =>
        {
            using JsonDocument body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            JsonElement root = body.RootElement;
            bool materializing = root.GetProperty("method").GetString() == WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod;
            if (materializing)
            {
                using JsonDocument grant = JsonDocument.Parse(DecodeGrant(request));
                string destination = grant.RootElement.GetProperty("path").GetString()!;
                File.WriteAllText(Path.Combine(destination, "historical.content"), "before");
                File.WriteAllText(Path.Combine(destination, "effective.content"), "before");
            }
            var result = new Dictionary<string, object>
            {
                ["documentId"] = DocumentId.ToString("D"),
                ["historicalRevisionId"] = "44444444-4444-4444-8444-444444444444",
                ["effectiveRevisionId"] = RevisionId.ToString("D"),
                ["historicalContentHash"] = BeforeHash,
                ["effectiveContentHash"] = BeforeHash,
            };
            if (materializing)
            {
                result["historicalMimeType"] = "application/octet-stream";
                result["effectiveMimeType"] = "application/octet-stream";
            }
            else result["stable"] = true;
            return RpcSuccess(root, JsonSerializer.Serialize(result));
        });
        using WorkspaceV2HttpGateway gateway = Gateway(handler);
        var binding = new WorkspaceDocumentBinding(WorkspaceId, 7, true, directory.Path, gateway,
            [WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod, WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod]);
        var capabilities = new DocumentCapabilityStore();
        string handle = capabilities.Issue(WorkspaceId, 7, DocumentId, $"synthetic.{extension}", RevisionId, ["diff"]);
        WorkspaceDocumentDiffCoordinator? coordinator = null;
        var epochs = new FakeEpochLeaseSource();
        var engine = new InspectingDiffEngine(() =>
        {
            if (extension == "epoch") epochs.Current = false;
            else if (closeDuringPublication) time.OnNextRead = () => coordinator!.CloseAllSessions();
        });
        coordinator = new WorkspaceDocumentDiffCoordinator(epochs, engine, broker);
        var compared = await coordinator.CompareAsync(binding, capabilities.Resolve(handle, "diff", WorkspaceId, 7),
            handle, "44444444-4444-4444-8444-444444444444", RevisionId.ToString("D"), CancellationToken.None);
        if (closeDuringPublication)
        {
            Assert.AreEqual(DocumentDiffSessionFailure.Stale, compared.Failure);
        }
        else
        {
            Assert.IsNotNull(compared.Session);
            Assert.IsTrue(compared.Session.Warnings.Contains(DocumentDiffWarning.PartialCoverage));
            Assert.IsTrue(compared.Session.Coverage.Areas.Any(area => area.Status == DocumentDiffCoverageStatus.NotCovered));
            using (var reader = broker.OpenRead(compared.Session.SessionId, WorkspaceId, 7, DocumentDiffArtifactKind.ChangeIndex))
            {
                time.Now += TimeSpan.FromMinutes(2);
                broker.CleanupExpired();
                var expired = await coordinator.ReadPageAsync(binding, new(compared.Session.SessionId, null, 1), CancellationToken.None);
                Assert.AreEqual(DocumentDiffPageFailure.SessionExpired, expired.Failure);
                Assert.IsTrue(Directory.GetDirectories(directory.Path).Length > 0);
            }
        }
        Assert.AreEqual(0, Directory.GetFileSystemEntries(directory.Path).Length);
    }

    [TestMethod]
    [DataRow("ready")]
    [DataRow("missing")]
    [DataRow("invalid")]
    [DataRow("stale")]
    public async Task ProductionDocxWorkerPublishesValidatedPagesOnlyAfterAuthorityCAS(string mode)
    {
        string repo = new DirectoryInfo(AppContext.BaseDirectory).FullName;
        while (!File.Exists(Path.Combine(repo, ".ci/project.json")))
            repo = Directory.GetParent(repo)!.FullName;
        string configuration = typeof(WorkspaceDocumentOsAdapterTests).Assembly
            .GetCustomAttributes(typeof(System.Reflection.AssemblyConfigurationAttribute), false)
            .Cast<System.Reflection.AssemblyConfigurationAttribute>().Single().Configuration;
        string fixtures = Path.Combine(repo, "desktop/tests/VibeTable.DocumentDiff.OpenXml.Tests/TestData/Qualification/docx");
        byte[] before = File.ReadAllBytes(Path.Combine(fixtures, mode == "invalid" ? "corrupt.docx" : "format-before.docx"));
        byte[] after = File.ReadAllBytes(Path.Combine(fixtures, "format-after.docx"));
        // Simulates the authority's content-addressed materialization contract.
        string beforeHash = "sha256:" + Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(before)).ToLowerInvariant();
        string afterHash = "sha256:" + Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(after)).ToLowerInvariant();
        using var directory = new TemporaryDirectory();
        using var broker = new DocumentDiffArtifactBroker(directory.Path);
        var handler = new RecordingHandler(request =>
        {
            using JsonDocument body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            JsonElement root = body.RootElement;
            bool materializing = root.GetProperty("method").GetString() == WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod;
            if (materializing)
            {
                using JsonDocument grant = JsonDocument.Parse(DecodeGrant(request));
                string input = grant.RootElement.GetProperty("path").GetString()!;
                File.WriteAllBytes(Path.Combine(input, "historical.content"), before);
                File.WriteAllBytes(Path.Combine(input, "effective.content"), after);
            }
            var result = new Dictionary<string, object>
            {
                ["documentId"] = DocumentId.ToString("D"),
                ["historicalRevisionId"] = "44444444-4444-4444-8444-444444444444",
                ["effectiveRevisionId"] = RevisionId.ToString("D"),
                ["historicalContentHash"] = beforeHash,
                ["effectiveContentHash"] = afterHash,
            };
            if (materializing)
            {
                result["historicalMimeType"] = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
                result["effectiveMimeType"] = result["historicalMimeType"];
            }
            else result["stable"] = mode != "stale";
            return RpcSuccess(root, JsonSerializer.Serialize(result));
        });
        using WorkspaceV2HttpGateway gateway = Gateway(handler);
        var binding = new WorkspaceDocumentBinding(WorkspaceId, 7, true, directory.Path, gateway,
            [WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod, WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod]);
        var capabilities = new DocumentCapabilityStore();
        string handle = capabilities.Issue(WorkspaceId, 7, DocumentId, "synthetic.docx", RevisionId, ["diff"]);
        string worker = mode == "missing" ? Path.Combine(repo, "build/unavailable-document-diff-worker.exe")
            : Path.Combine(repo, "desktop/src/VibeTable.Desktop/bin", configuration,
                "net10.0-windows/resources/document-diff/VibeTable.DocumentDiff.Worker.exe");
        var coordinator = new WorkspaceDocumentDiffCoordinator(new FakeEpochLeaseSource(),
            new InspectingDiffEngine(), broker, worker, retainContext: true);
        var compared = await coordinator.CompareAsync(binding, capabilities.Resolve(handle, "diff", WorkspaceId, 7),
            handle, "44444444-4444-4444-8444-444444444444", RevisionId.ToString("D"), CancellationToken.None);
        if (mode == "ready")
        {
            Assert.IsNotNull(compared.Session);
            Assert.AreEqual(3, compared.Session.Summary.TotalChangeGroups);
            Assert.AreEqual(2, compared.Session.Summary.FormattingChanges);
            Assert.IsTrue(compared.Session.Warnings.Contains(DocumentDiffWarning.PartialCoverage));
            var page = await coordinator.ReadPageAsync(binding, new(compared.Session.SessionId, null, 1), CancellationToken.None);
            Assert.IsNotNull(page.Page);
            Assert.AreEqual(1, page.Page.Changes.Count);
            Assert.IsNotNull(page.Page.NextCursor);
            var next = await coordinator.ReadPageAsync(binding, new(compared.Session.SessionId, page.Page.NextCursor, 50), CancellationToken.None);
            Assert.AreEqual(2, next.Page!.Changes.Count);
            DocumentDiffChange change = page.Page.Changes.Concat(next.Page.Changes).First(c => c.SourceContext?.After is not null);
            var context = await coordinator.ReadChangeContextAsync(binding, compared.Session.SessionId, change.ChangeId,
                false, 4096, CancellationToken.None);
            JsonElement wire = JsonSerializer.SerializeToElement(context, new JsonSerializerOptions(JsonSerializerDefaults.Web));
            Assert.AreEqual("available", wire.GetProperty("status").GetString());
            Assert.AreEqual(JsonValueKind.Null, wire.GetProperty("sourceRange").ValueKind);
            Assert.IsFalse(string.IsNullOrEmpty(wire.GetProperty("text").GetString()));
            coordinator.CloseSession(compared.Session.SessionId);
        }
        else
            Assert.AreEqual(mode switch {
                "missing" => DocumentDiffSessionFailure.ProviderUnavailable,
                "invalid" => DocumentDiffSessionFailure.InvalidContent,
                _ => DocumentDiffSessionFailure.Stale,
            }, compared.Failure);
        Assert.AreEqual(0, Directory.GetFileSystemEntries(directory.Path).Length);
        CollectionAssert.AreEqual(before, File.ReadAllBytes(Path.Combine(fixtures,
            mode == "invalid" ? "corrupt.docx" : "format-before.docx")));
        CollectionAssert.AreEqual(after, File.ReadAllBytes(Path.Combine(fixtures, "format-after.docx")));
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task ProductionXlsxPagesCarryCacheWarningAndAuthorityCAS(bool stale)
    {
        string repo = AppContext.BaseDirectory;
        while (!File.Exists(Path.Combine(repo, ".ci/project.json")))
            repo = Directory.GetParent(repo)!.FullName;
        string fixtures = Path.Combine(repo, "desktop/tests/VibeTable.DocumentDiff.OpenXml.Tests/TestData/Qualification/xlsx");
        byte[] before = File.ReadAllBytes(Path.Combine(fixtures, "format-before.xlsx"));
        byte[] after = File.ReadAllBytes(Path.Combine(fixtures, "format-after.xlsx"));
        // Simulates the authority's existing content-addressed materialization contract.
        string beforeHash = "sha256:" + Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(before)).ToLowerInvariant();
        string afterHash = "sha256:" + Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(after)).ToLowerInvariant();
        using var directory = new TemporaryDirectory();
        using var broker = new DocumentDiffArtifactBroker(directory.Path);
        var handler = new RecordingHandler(request =>
        {
            using JsonDocument body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            JsonElement root = body.RootElement;
            bool materializing = root.GetProperty("method").GetString() == WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod;
            if (materializing)
            {
                using JsonDocument grant = JsonDocument.Parse(DecodeGrant(request));
                string input = grant.RootElement.GetProperty("path").GetString()!;
                File.WriteAllBytes(Path.Combine(input, "historical.content"), before);
                File.WriteAllBytes(Path.Combine(input, "effective.content"), after);
            }
            var result = new Dictionary<string, object>
            {
                ["documentId"] = DocumentId.ToString("D"),
                ["historicalRevisionId"] = "44444444-4444-4444-8444-444444444444",
                ["effectiveRevisionId"] = RevisionId.ToString("D"),
                ["historicalContentHash"] = beforeHash,
                ["effectiveContentHash"] = afterHash,
            };
            if (materializing)
            {
                result["historicalMimeType"] = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
                result["effectiveMimeType"] = result["historicalMimeType"];
            }
            else result["stable"] = !stale;
            return RpcSuccess(root, JsonSerializer.Serialize(result));
        });
        using WorkspaceV2HttpGateway gateway = Gateway(handler);
        var binding = new WorkspaceDocumentBinding(WorkspaceId, 7, true, directory.Path, gateway,
            [WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod, WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod]);
        var capabilities = new DocumentCapabilityStore();
        string handle = capabilities.Issue(WorkspaceId, 7, DocumentId, "synthetic.xlsx", RevisionId, ["diff"]);
        var coordinator = new WorkspaceDocumentDiffCoordinator(new FakeEpochLeaseSource(),
            new VibeTable.DocumentDiff.OpenXml.OpenXmlDocumentDiffEngine(), broker);
        var compared = await coordinator.CompareAsync(binding, capabilities.Resolve(handle, "diff", WorkspaceId, 7),
            handle, "44444444-4444-4444-8444-444444444444", RevisionId.ToString("D"), CancellationToken.None);
        if (stale)
            Assert.AreEqual(DocumentDiffSessionFailure.Stale, compared.Failure);
        else
        {
            Assert.IsNotNull(compared.Session);
            Assert.AreEqual(DocumentDiffFormat.Xlsx, compared.Session.Format);
            Assert.AreEqual(DocumentDiffProvider.XlsxBuiltIn, compared.Session.Provider);
            Assert.AreEqual(3, compared.Session.Summary.TotalChangeGroups);
            Assert.AreEqual(1, compared.Session.Summary.FormattingChanges);
            Assert.AreEqual(2, compared.Session.Summary.OtherChanges);
            Assert.IsTrue(compared.Session.Warnings.Contains(DocumentDiffWarning.CachedValuesNotRecalculated));
            Assert.IsTrue(compared.Session.Warnings.Contains(DocumentDiffWarning.PartialCoverage));
            var page = await coordinator.ReadPageAsync(binding, new(compared.Session.SessionId, null, 1), CancellationToken.None);
            Assert.IsNotNull(page.Page);
            DocumentDiffChange format = page.Page.Changes.Single();
            Assert.AreEqual(DocumentDiffChangeKind.Format, format.Kind);
            Assert.AreEqual("报价表", format.Location.SheetName);
            Assert.AreEqual("B7", format.Location.CellAddress);
            StringAssert.Contains(string.Concat(format.Before!.Runs.Select(run => run.Text)), "numFmt=builtin:2");
            StringAssert.Contains(string.Concat(format.After!.Runs.Select(run => run.Text)), "numFmt=builtin:10");
            var next = await coordinator.ReadPageAsync(binding, new(compared.Session.SessionId, page.Page.NextCursor, 50), CancellationToken.None);
            Assert.IsNotNull(next.Page);
            CollectionAssert.AreEqual(new[] { "row 8 hidden: true", "hidden columns: 6:6" },
                next.Page.Changes.Select(change => string.Concat(change.Before!.Runs.Select(run => run.Text))).ToArray());
            CollectionAssert.AreEqual(new[] { "row 8 hidden: false", "hidden columns: <none>" },
                next.Page.Changes.Select(change => string.Concat(change.After!.Runs.Select(run => run.Text))).ToArray());
            coordinator.CloseSession(compared.Session.SessionId);
            var expired = await coordinator.ReadPageAsync(binding, new(compared.Session.SessionId, null, 50), CancellationToken.None);
            Assert.AreEqual(DocumentDiffPageFailure.SessionExpired, expired.Failure);
        }
        Assert.AreEqual(0, Directory.GetFileSystemEntries(directory.Path).Length);
        CollectionAssert.AreEqual(before, File.ReadAllBytes(Path.Combine(fixtures, "format-before.xlsx")));
        CollectionAssert.AreEqual(after, File.ReadAllBytes(Path.Combine(fixtures, "format-after.xlsx")));
    }

    [TestMethod]
    [DataRow(401, true)]
    [DataRow(0, false)]
    public async Task ExportReadsTheWholeSessionInOrder(int count, bool truncated)
    {
        using var directory = new TemporaryDirectory();
        string exportDirectory = Directory.CreateDirectory(Path.Combine(directory.Path, "exports")).FullName;
        var picker = new RecordingPicker { Selected = exportDirectory };
        DocumentDiffChange[] scripted = ScriptedChanges(count);
        using WorkspaceV2HttpGateway gateway = Gateway(DiffExportHandler());
        using WorkspaceDocumentOsAdapter adapter = DiffExportAdapter(
            directory.Path, gateway, picker, new FakeEpochLeaseSource(), ScriptedDetails(scripted, truncated));
        DocumentDiffSession compared = await CompareForExportAsync(adapter);
        Assert.IsTrue(compared.CanExportComparisonArtifact);
        DocumentDiffChangePageResult first = await adapter.ReadDiffPageAsync(
            new(compared.SessionId, null, 1), CancellationToken.None);
        Assert.AreEqual(count > 1, first.Page!.NextCursor is not null);

        FakeWebReplySink.Reply completed = await ExportThroughControllerAsync(adapter, compared.SessionId, "json");
        Assert.AreEqual("document.diffExportCompleted", completed.Type);
        var json = (DocumentDiffExportResult)completed.Payload!;
        Assert.AreEqual("saved", json.Outcome);
        Assert.AreEqual(count, json.ChangeCount);
        Assert.IsTrue(json.PagesRead >= Math.Max(1, (count + 199) / 200));
        Assert.AreEqual(DocumentFilePickPurpose.ExportDiffReport, picker.Last.Purpose);
        string jsonText = await File.ReadAllTextAsync(Path.Combine(exportDirectory, json.FileName!));
        using (JsonDocument report = JsonDocument.Parse(jsonText))
        {
            JsonElement root = report.RootElement;
            Assert.AreEqual(1, root.GetProperty("reportVersion").GetInt32());
            Assert.AreEqual(WorkspaceId, root.GetProperty("workspaceId").GetGuid());
            Assert.AreEqual(7UL, root.GetProperty("sessionEpoch").GetUInt64());
            Assert.AreEqual("reports/报价表.txt", root.GetProperty("document").GetProperty("relativePath").GetString());
            var web = new JsonSerializerOptions(JsonSerializerDefaults.Web);
            Assert.IsTrue(JsonElement.DeepEquals(JsonSerializer.SerializeToElement(compared, web), root.GetProperty("session")));
            Assert.IsTrue(JsonElement.DeepEquals(JsonSerializer.SerializeToElement(scripted, web), root.GetProperty("changes")));
            JsonElement export = root.GetProperty("export");
            Assert.IsTrue(export.GetProperty("complete").GetBoolean());
            Assert.AreEqual(truncated, export.GetProperty("engineTruncated").GetBoolean());
            Assert.AreEqual(truncated, export.GetProperty("coverageLimited").GetBoolean());
            Assert.AreEqual(json.PagesRead, export.GetProperty("pagesRead").GetInt32());
            Assert.AreEqual(count, export.GetProperty("changeCount").GetInt32());
        }

        DocumentDiffExportResult html = await adapter.ExportDiffReportAsync(
            compared.SessionId, "html", CancellationToken.None);
        Assert.AreEqual("saved", html.Outcome);
        Assert.AreEqual(json.PagesRead, html.PagesRead);
        string htmlText = await File.ReadAllTextAsync(Path.Combine(exportDirectory, html.FileName!));
        Assert.StartsWith("<!DOCTYPE html>", htmlText);
        Assert.Contains("Content-Security-Policy", htmlText);
        Assert.DoesNotContain("<script", htmlText);
        Assert.DoesNotContain("<link", htmlText);
        Assert.Contains(WorkspaceId.ToString("D"), htmlText);
        Assert.Contains(compared.HistoricalRevisionId.ToString("D"), htmlText);
        Assert.Contains(compared.EffectiveRevisionId.ToString("D"), htmlText);
        Assert.Contains($"导出完成。从首条起分页读取 {html.PagesRead} 页，共 {count} 条。", htmlText);
        if (count > 0)
        {
            Assert.Contains("&lt;img src=x onerror=alert(1)&gt;", htmlText);
            Assert.DoesNotContain("<img", htmlText);
            Assert.Contains("👩🏻‍💻", WebUtility.HtmlDecode(htmlText));
            Assert.Contains("e\u0301", WebUtility.HtmlDecode(htmlText));
            Assert.Contains("part=body paragraphIndex=2", htmlText);
            Assert.Contains("修订前样式：粗体", htmlText);
            Assert.Contains("part=worksheet sheetName=报价表 cellAddress=D2", htmlText);
            Assert.Contains("引擎结果截断</dt><dd>是", htmlText);
        }
        int next = 0;
        foreach (DocumentDiffChange change in scripted)
        {
            int at = htmlText.IndexOf($"id=\"change-{change.ChangeId:N}\"", next, StringComparison.Ordinal);
            Assert.IsTrue(at >= next);
            next = at + 1;
        }

        picker.Selected = null;
        Assert.AreEqual("cancelled", (await adapter.ExportDiffReportAsync(
            compared.SessionId, "html", CancellationToken.None)).Outcome);
        picker.Selected = exportDirectory;
        adapter.CloseDiffSession(compared.SessionId);
        Assert.AreEqual("sessionExpired", (await adapter.ExportDiffReportAsync(
            compared.SessionId, "html", CancellationToken.None)).Failure);
        CollectionAssert.AreEquivalent(new[] { json.FileName, html.FileName },
            Directory.GetFiles(exportDirectory).Select(Path.GetFileName).ToArray());
    }

    [TestMethod]
    [DataRow("closed", "stale")]
    [DataRow("epochChanged", "stale")]
    [DataRow("cancelled", "cancelled")]
    public async Task ExportChecksCurrentSessionAndCancellationWhenPublishing(string interrupt, string failure)
    {
        using var directory = new TemporaryDirectory();
        using var cancellation = new CancellationTokenSource();
        string exportDirectory = Directory.CreateDirectory(Path.Combine(directory.Path, "exports")).FullName;
        var picker = new RecordingPicker { Selected = exportDirectory };
        var epochs = new FakeEpochLeaseSource();
        using WorkspaceV2HttpGateway gateway = Gateway(DiffExportHandler());
        using WorkspaceDocumentOsAdapter adapter = DiffExportAdapter(
            directory.Path, gateway, picker, epochs, ScriptedDetails(ScriptedChanges(1)));
        DocumentDiffSession compared = await CompareForExportAsync(adapter);
        epochs.BeforeUseCurrent = () =>
        {
            Assert.HasCount(1, Directory.GetFiles(exportDirectory, "*.tmp"));
            if (interrupt == "closed") adapter.CloseDiffSession(compared.SessionId);
            if (interrupt == "epochChanged") epochs.Current = false;
            if (interrupt == "cancelled") cancellation.Cancel();
        };

        DocumentDiffExportResult result = await adapter.ExportDiffReportAsync(
            compared.SessionId, "html", cancellation.Token);

        Assert.AreEqual("failed", result.Outcome);
        Assert.AreEqual(failure, result.Failure);
        Assert.IsNull(result.FileName);
        Assert.HasCount(0, Directory.GetFileSystemEntries(exportDirectory));
        if (interrupt == "cancelled")
        {
            DocumentDiffChangePageResult page = await adapter.ReadDiffPageAsync(
                new(compared.SessionId, null, 1), CancellationToken.None);
            Assert.AreEqual(DocumentDiffResultOutcome.Ready, page.Outcome);
        }
    }

    [TestMethod]
    public async Task ExportFitsLongFileNameWithoutSplittingASurrogatePair()
    {
        using var directory = new TemporaryDirectory();
        string exportDirectory = Directory.CreateDirectory(Path.Combine(directory.Path, "exports")).FullName;
        var picker = new RecordingPicker { Selected = exportDirectory };
        string retainedStem = new string('字', 210);
        string relativePath = "reports/" + retainedStem + "📄尾部内容.txt";
        using WorkspaceV2HttpGateway gateway = Gateway(DiffExportHandler(relativePath));
        using WorkspaceDocumentOsAdapter adapter = DiffExportAdapter(directory.Path, gateway, picker,
            new FakeEpochLeaseSource(), ScriptedDetails([]), relativePath);
        DocumentDiffSession session = await CompareForExportAsync(adapter);

        DocumentDiffExportResult result = await adapter.ExportDiffReportAsync(
            session.SessionId, "html", CancellationToken.None);

        Assert.AreEqual("saved", result.Outcome);
        string fileName = result.FileName!;
        string versionPair = session.HistoricalRevisionId.ToString("N")[..8] + "-" + session.EffectiveRevisionId.ToString("N")[..8];
        Assert.StartsWith(retainedStem + ".diff." + versionPair + ".", fileName);
        Assert.AreEqual(254, fileName.Length);
        Assert.IsTrue(System.Text.RegularExpressions.Regex.IsMatch(fileName, @"\.\d{8}-\d{6}\.html$"));
        Assert.IsTrue(File.Exists(Path.Combine(exportDirectory, fileName)));
    }

    [TestMethod]
    [DataRow("html", 1)]
    [DataRow("json", 2)]
    public async Task ExportNeverCommitsWhenTheIndexEndsBeforeALaterPage(string format, int retainedPages)
    {
        using var directory = new TemporaryDirectory();
        string exportDirectory = Directory.CreateDirectory(Path.Combine(directory.Path, "exports")).FullName;
        var picker = new RecordingPicker { Selected = exportDirectory };
        const int pageSize = WorkspaceDocumentDiffCoordinator.ExportPageSize;
        int retainedChanges = pageSize * retainedPages;
        DocumentDiffChange[] indexed = Enumerable.Range(0, retainedChanges + 1).Select(_ =>
            new DocumentDiffChange(Guid.NewGuid(), DocumentDiffChangeKind.Other, new(DocumentDiffPart.Body),
                null, null, DocumentDiffConfidence.Exact)).ToArray();
        using WorkspaceV2HttpGateway gateway = Gateway(DiffExportHandler());
        using WorkspaceDocumentOsAdapter adapter = DiffExportAdapter(
            directory.Path, gateway, picker, new FakeEpochLeaseSource(), ScriptedDetails(indexed));
        DocumentDiffSession session = await CompareForExportAsync(adapter);
        string index = Directory.GetFiles(Path.Combine(directory.Path, "diff-sessions"),
            "changes.jsonl", SearchOption.AllDirectories).Single();
        string[] rows = await File.ReadAllLinesAsync(index);
        Assert.HasCount(retainedChanges + 1, rows);
        long retainedBytes = rows.Take(retainedChanges).Sum(row => (long)Encoding.UTF8.GetByteCount(row) + 1);
        using (FileStream stream = File.OpenWrite(index))
            stream.SetLength(retainedBytes);
        string? cursor = null;
        for (int page = 0; page < retainedPages; page++)
        {
            DocumentDiffChangePageResult prior = await adapter.ReadDiffPageAsync(
                new(session.SessionId, cursor, pageSize), CancellationToken.None);
            Assert.IsNotNull(prior.Page);
            Assert.HasCount(pageSize, prior.Page.Changes);
            cursor = prior.Page.NextCursor;
            Assert.IsNotNull(cursor);
        }

        FakeWebReplySink.Reply reply = await ExportThroughControllerAsync(adapter, session.SessionId, format);

        Assert.AreEqual("operation.failed", reply.Type);
        Assert.AreEqual("DOCUMENT_DIFF_EXPORT_FAILED",
            JsonSerializer.SerializeToElement(reply.Payload).GetProperty("code").GetString());
        Assert.IsEmpty(Directory.GetFileSystemEntries(exportDirectory));
    }

    [TestMethod]
    public async Task ExportReportsTimeoutWithoutRetiringTheComparison()
    {
        using var directory = new TemporaryDirectory();
        string exportDirectory = Directory.CreateDirectory(Path.Combine(directory.Path, "exports")).FullName;
        var picker = new RecordingPicker { Selected = exportDirectory };
        var epochs = new FakeEpochLeaseSource();
        using WorkspaceV2HttpGateway gateway = Gateway(DiffExportHandler());
        using WorkspaceDocumentOsAdapter adapter = DiffExportAdapter(
            directory.Path, gateway, picker, epochs, ScriptedDetails(ScriptedChanges(1)));
        DocumentDiffSession session = await CompareForExportAsync(adapter);
        epochs.BeforeUseCurrent = () => throw new OperationCanceledException("Synthetic export timeout.");

        FakeWebReplySink.Reply reply = await ExportThroughControllerAsync(adapter, session.SessionId, "json");

        Assert.AreEqual("document.diffExportCompleted", reply.Type);
        var result = (DocumentDiffExportResult)reply.Payload!;
        Assert.AreEqual("failed", result.Outcome);
        Assert.AreEqual("timeout", result.Failure);
        Assert.IsNull(result.FileName);
        Assert.IsEmpty(Directory.GetFileSystemEntries(exportDirectory));
        DocumentDiffChangePageResult page = await adapter.ReadDiffPageAsync(
            new(session.SessionId, null, 1), CancellationToken.None);
        Assert.AreEqual(DocumentDiffResultOutcome.Ready, page.Outcome);
    }

    private static async Task<FakeWebReplySink.Reply> ExportThroughControllerAsync(
        WorkspaceDocumentOsAdapter adapter, Guid sessionId, string format)
    {
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        await controller.DispatchAsync(Request("document.diffExportRequested", "export-report",
            JsonSerializer.Serialize(new { sessionId, format })));
        FakeWebReplySink.Reply reply = sink.Replies.Single();
        Assert.AreEqual("export-report", reply.RequestId);
        return reply;
    }

    private static RecordingHandler DiffExportHandler(string relativePath = "reports/报价表.txt")
        => new(request =>
        {
            using JsonDocument body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            JsonElement root = body.RootElement;
            switch (root.GetProperty("method").GetString())
            {
                case WorkspaceDocumentOsAdapter.QueryDocumentsMethod:
                    return RpcSuccess(root, DocumentQueryResult(FileDocumentSummary(relativePath, 3)));
                case WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod:
                    using (JsonDocument grant = JsonDocument.Parse(DecodeGrant(request)))
                    {
                        string destination = grant.RootElement.GetProperty("path").GetString()!;
                        File.WriteAllText(Path.Combine(destination, WorkspaceDocumentDiffCoordinator.HistoricalFileName), "before");
                        File.WriteAllText(Path.Combine(destination, WorkspaceDocumentDiffCoordinator.EffectiveFileName), "after");
                    }
                    return RpcSuccess(root, DiffPair(materialized: true));
                case WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod:
                    return RpcSuccess(root, DiffPair(materialized: false));
                default:
                    throw new AssertFailedException(root.GetRawText());
            }
        });

    private static WorkspaceDocumentOsAdapter DiffExportAdapter(
        string root, WorkspaceV2HttpGateway gateway, RecordingPicker picker,
        FakeEpochLeaseSource epochs, DocumentDiffDetails details, string relativePath = "reports/报价表.txt")
    {
        string workspaceRoot = Path.Combine(root, "workspace");
        string file = Path.Combine(workspaceRoot, "files", relativePath);
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        File.WriteAllText(file, "current leaf");
        return Adapter(workspaceRoot, gateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod, WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod,
                WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod],
            epochs, new ScriptedDiffEngine(() => details), Path.Combine(root, "diff-sessions"), picker);
    }

    private static async Task<DocumentDiffSession> CompareForExportAsync(WorkspaceDocumentOsAdapter adapter)
    {
        DocumentBridgeEntry entry = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries.Single();
        DocumentDiffSessionResult compared = await adapter.CompareAsync(
            entry.EntryHandle, "44444444-4444-4444-8444-444444444444",
            RevisionId.ToString("D"), CancellationToken.None);
        Assert.AreEqual(DocumentDiffResultOutcome.Ready, compared.Outcome);
        return compared.Session!;
    }

    private static DocumentDiffChange[] ScriptedChanges(int count)
    {
        string[] texts =
        [
            "100万元", "120万元", "e\u0301", "👩🏻‍💻", "<img src=x onerror=alert(1)>", "报价表 & \"折扣\"", "中\u200d文",
        ];
        var changes = new List<DocumentDiffChange>(count);
        for (int index = 0; index < count; index++)
        {
            var kind = (DocumentDiffChangeKind)(index % 8);
            var beforeRun = new DocumentDiffRichRun(
                texts[index % texts.Length], DocumentDiffRichRunRole.Deleted,
                bold: index % 3 == 0 ? true : (bool?)null,
                fontSizePt: index % 5 == 0 ? 12 : (double?)null,
                fontFamily: index % 7 == 0 ? "Aptos" : null);
            var afterRun = new DocumentDiffRichRun(
                texts[(index + 1) % texts.Length], DocumentDiffRichRunRole.Inserted,
                italic: index % 4 == 0 ? false : (bool?)null,
                foreground: index % 6 == 0 ? "#123456" : null);
            DocumentDiffRichSnippet? before = kind == DocumentDiffChangeKind.Insert
                ? null : new DocumentDiffRichSnippet([beforeRun]);
            DocumentDiffRichSnippet? after = kind == DocumentDiffChangeKind.Delete
                ? null : new DocumentDiffRichSnippet([afterRun]);
            DocumentDiffLocation location = index % 2 == 0
                ? new DocumentDiffLocation(DocumentDiffPart.Body, paragraphIndex: index,
                    nearestHeading: index % 9 == 0 ? "第三节 <金额>" : null)
                : new DocumentDiffLocation(DocumentDiffPart.Worksheet, sheetName: "报价表", cellAddress: $"D{index + 1}");
            changes.Add(new DocumentDiffChange(Guid.NewGuid(), kind, location, before, after, DocumentDiffConfidence.Exact));
        }
        return changes.ToArray();
    }

    private static DocumentDiffDetails ScriptedDetails(DocumentDiffChange[] changes, bool truncated = false)
    {
        int Of(DocumentDiffChangeKind kind) => changes.Count(change => change.Kind == kind);
        return new DocumentDiffDetails(
            DocumentDiffFormat.Text,
            changes,
            new DocumentDiffCoverage([new(DocumentDiffCoverageArea.VisibleText,
                truncated ? DocumentDiffCoverageStatus.Partial : DocumentDiffCoverageStatus.Covered)], truncated))
        {
            Summary = new DocumentDiffSummary(
                changes.Length, changes.Length, Of(DocumentDiffChangeKind.Insert), Of(DocumentDiffChangeKind.Delete),
                Of(DocumentDiffChangeKind.Replace), Of(DocumentDiffChangeKind.Move), Of(DocumentDiffChangeKind.Format),
                Of(DocumentDiffChangeKind.Table), Of(DocumentDiffChangeKind.Comment), Of(DocumentDiffChangeKind.Other)),
        };
    }

    private static string DiffPair(bool materialized)
    {
        var fields = new Dictionary<string, object>
        {
            ["documentId"] = DocumentId,
            ["historicalRevisionId"] = "44444444-4444-4444-8444-444444444444",
            ["effectiveRevisionId"] = RevisionId,
            ["historicalContentHash"] = BeforeHash,
            ["effectiveContentHash"] = AfterHash,
        };
        if (materialized)
        {
            fields["historicalMimeType"] = "text/plain";
            fields["effectiveMimeType"] = "text/plain";
        }
        else
        {
            fields["stable"] = true;
        }
        return JsonSerializer.Serialize(fields);
    }

    private sealed class ScriptedDiffEngine(Func<DocumentDiffDetails> details) : IDocumentDiffEngine
    {
        public Task<DocumentDiffOutcome> CompareAsync(DocumentDiffRequest request, CancellationToken cancellationToken)
            => Task.FromResult(DocumentDiffOutcome.Changed with { Details = details() });
    }

    private sealed class PublicationTimeProvider : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = DateTimeOffset.UtcNow;
        public Action? OnNextRead { get; set; }
        public override DateTimeOffset GetUtcNow()
        {
            Action? action = OnNextRead;
            OnNextRead = null;
            action?.Invoke();
            return Now;
        }
    }

    private static WorkspaceDocumentOsAdapter Adapter(
        string workspaceRoot,
        WorkspaceV2HttpGateway gateway,
        IReadOnlyCollection<string> methods,
        IWorkspaceHostEpochLeaseSource? epochs = null,
        IDocumentDiffEngine? engine = null,
        string? diffRoot = null,
        ILocalDocumentFilePicker? picker = null,
        ILocalDocumentActions? actions = null)
    {
        var binding = new WorkspaceDocumentBinding(
            WorkspaceId,
            7,
            true,
            workspaceRoot,
            gateway,
            methods);
        return new WorkspaceDocumentOsAdapter(
            () => binding,
            new DocumentCapabilityStore(),
            actions ?? new NoopActions(),
            new NoopPreview(),
            picker ?? new NoopPicker(),
            epochs,
            engine,
            diffRoot);
    }

    private static WorkspaceV2HttpGateway Gateway(HttpMessageHandler handler)
        => new(
            () => new PocketBaseAdminContext(
                new Uri(
                    "http://127.0.0.1:43125/api/vibetable/v1/admin/bootstrap"),
                new Uri("http://127.0.0.1:43125/"),
                "X-VibeTable-Session",
                "private-secret"),
            handler);

    private static string FileDocument(string relativePath, ulong nextFormalVersion)
        => $$"""
        {
          "contractVersion":"2.0",
          "documentId":"{{DocumentId:D}}",
          "workspaceId":"{{WorkspaceId:D}}",
          "relativePath":"{{relativePath}}",
          "status":"active",
          "effectiveRevisionId":"{{RevisionId:D}}",
          "nextRevisionOrdinal":{{nextFormalVersion}},
          "nextFormalVersion":{{nextFormalVersion}}
        }
        """;

    private static string FileDocumentSummary(string relativePath, ulong formalVersion)
        => $$"""
        {
          "contractVersion":"2.0",
          "documentId":"{{DocumentId:D}}",
          "relativePath":"{{relativePath}}",
          "displayName":"{{Path.GetFileName(relativePath)}}",
          "extension":"{{Path.GetExtension(relativePath).TrimStart('.')}}",
          "mimeType":"text/plain",
          "sizeBytes":12,
          "effectiveRevisionId":"{{RevisionId:D}}",
          "effectiveRevisionCreatedAt":"2026-08-12T09:00:00Z",
          "formalVersion":{{formalVersion}},
          "status":"active"
        }
        """;

    private static string DocumentQueryResult(string document)
        => $$"""{"documents":[{{document}}],"nextCursor":null,"topologyRevision":4}""";

    private static HttpResponseMessage RpcSuccess(
        JsonElement request,
        string resultJson)
        => Json(
            "{\"jsonrpc\":\"2.0\",\"id\":"
            + JsonSerializer.Serialize(request.GetProperty("id").GetString())
            + ",\"wire\":"
            + request.GetProperty("wire").GetRawText()
            + ",\"result\":"
            + resultJson
            + "}");

    private static string DecodeGrant(HttpRequestMessage request)
    {
        string encoded = request.Headers
            .GetValues("X-VibeTable-Path-Grant")
            .Single()
            .Replace('-', '+')
            .Replace('_', '/');
        encoded += new string('=', (4 - encoded.Length % 4) % 4);
        return Encoding.UTF8.GetString(Convert.FromBase64String(encoded));
    }

    private static RoutedWebRequest Request(
        string type,
        string requestId,
        string payload,
        WorkspaceWireScope? scope = null)
    {
        using JsonDocument document = JsonDocument.Parse(payload);
        return new RoutedWebRequest(
            type,
            requestId,
            document.RootElement.Clone(),
            string.Empty,
            scope);
    }

    private static WorkspaceWireScope WorkspaceScope()
        => new()
        {
            Scope = "workspace",
            WorkspaceId = WorkspaceId,
            SessionEpoch = 7,
            OperationId = Guid.NewGuid(),
            Sequence = 1,
        };

    private static HttpResponseMessage Json(string body)
        => new(HttpStatusCode.OK)
        {
            Content = new StringContent(body, Encoding.UTF8, "application/json"),
        };

    private sealed class RecordingHandler(
        Func<HttpRequestMessage, HttpResponseMessage> responder)
        : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
            => Task.FromResult(responder(request));
    }

    private sealed class AsyncRecordingHandler(
        Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> responder)
        : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
            => responder(request, cancellationToken);
    }

    private sealed class NoopActions : ILocalDocumentActions
    {
        public void Open(string fullPath) { }
        public void OpenWith(string fullPath) => Open(fullPath);
        public void Reveal(string fullPath) { }
    }

    private sealed class NoopPreview : ILocalDocumentPreview
    {
        public bool CanPreview(string fullPath) => false;
        public void Show(string fullPath) { }
        public void Dispose() { }
    }

    private sealed class BlockingListPreview(bool failFirst = false) : ILocalDocumentPreview
    {
        private int _calls;
        public TaskCompletionSource Started { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Release { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public bool CanPreview(string fullPath)
        {
            if (Interlocked.Increment(ref _calls) == 1)
            {
                Started.TrySetResult();
                Release.Task.GetAwaiter().GetResult();
                if (failFirst)
                    throw new IOException("Synthetic preview failure.");
            }
            return false;
        }

        public void Show(string fullPath) { }
        public void Dispose() => Release.TrySetResult();
    }
    private sealed class RecordingPicker : ILocalDocumentFilePicker
    {
        internal string? Selected { get; set; }
        internal (DocumentFilePickPurpose Purpose, string? Name) Last { get; private set; }

        public Task<string?> PickFileAsync(DocumentFilePickPurpose purpose, string? suggestedFileName,
            CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            Last = (purpose, suggestedFileName);
            return Task.FromResult(Selected);
        }
    }

    private sealed class NoopPicker : ILocalDocumentFilePicker
    {
        public Task<string?> PickFileAsync(
            DocumentFilePickPurpose purpose,
            string? suggestedFileName,
            CancellationToken token)
            => Task.FromResult<string?>(null);
    }

    private sealed class InspectingDiffEngine(Action? afterCompared = null) : IDocumentDiffEngine
    {
        public string? Before { get; private set; }
        public string? After { get; private set; }

        public async Task<DocumentDiffOutcome> CompareAsync(
            DocumentDiffRequest request,
            CancellationToken cancellationToken)
        {
            await using Stream before = await request.Before.OpenReadAsync(
                cancellationToken);
            await using Stream after = await request.After.OpenReadAsync(
                cancellationToken);
            using var beforeReader = new StreamReader(before);
            using var afterReader = new StreamReader(after);
            Before = await beforeReader.ReadToEndAsync(cancellationToken);
            After = await afterReader.ReadToEndAsync(cancellationToken);
            DocumentDiffOutcome result = await new DocumentDiffEngine().CompareAsync(request, cancellationToken);
            afterCompared?.Invoke();
            return result;
        }
    }

    private sealed class BlockingDiffEngine : IDocumentDiffEngine
    {
        public TaskCompletionSource<bool> Started { get; } = new(
            TaskCreationOptions.RunContinuationsAsynchronously);

        public bool CancellationObserved { get; private set; }

        public async Task<DocumentDiffOutcome> CompareAsync(
            DocumentDiffRequest request,
            CancellationToken cancellationToken)
        {
            Started.TrySetResult(true);
            try
            {
                await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
            }
            finally
            {
                CancellationObserved = cancellationToken.IsCancellationRequested;
            }
            return DocumentDiffOutcome.Changed;
        }
    }

    private sealed class FakeEpochLeaseSource(
        ulong initialSequence = 0) : IWorkspaceHostEpochLeaseSource
    {
        private ulong _sequence = initialSequence;

        public int LeaseCount { get; private set; }
        public int CompletedLeaseCount { get; private set; }
        public bool Current { get; set; } = true;

        public bool TryCaptureHost(
            Guid workspaceId,
            ulong sessionEpoch,
            Guid operationId,
            out WorkspaceRequestEpochLease? lease)
        {
            LeaseCount++;
            lease = new WorkspaceRequestEpochLease(
                new WorkspaceWireScope
                {
                    Scope = "workspace",
                    WorkspaceId = workspaceId,
                    SessionEpoch = sessionEpoch,
                    OperationId = operationId,
                    Sequence = ++_sequence,
                },
                CancellationToken.None,
                () => CompletedLeaseCount++);
            AfterCapture?.Invoke();
            return true;
        }

        public Action? AfterCapture { get; set; }
        public Action? BeforeUseCurrent { get; set; }

        public bool IsCurrent(WorkspaceRequestEpochLease? lease) => Current && lease is not null;

        public bool TryUseCurrent(WorkspaceRequestEpochLease? lease, Func<bool> action)
        {
            BeforeUseCurrent?.Invoke();
            return IsCurrent(lease) && action();
        }
    }

    private sealed class TemporaryDirectory : IDisposable
    {
        public TemporaryDirectory()
        {
            Path = System.IO.Path.Combine(
                System.IO.Path.GetTempPath(),
                "vibetable-desktop-tests",
                Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(Path);
        }

        public string Path { get; }

        public void Dispose()
        {
            if (Directory.Exists(Path))
                Directory.Delete(Path, recursive: true);
        }
    }
}
