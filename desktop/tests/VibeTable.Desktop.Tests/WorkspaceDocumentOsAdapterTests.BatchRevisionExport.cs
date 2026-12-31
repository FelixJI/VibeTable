using System.Text.Json;
using System.Text.Json.Nodes;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

public sealed partial class WorkspaceDocumentOsAdapterTests
{
    private const string SecondPin = "55555555-5555-4555-8555-555555555555";
    private const string ReadPins = "fileHistory.queryRecordPins";

    private static object BatchPin(string link, string revision, int version,
        Guid? document = null, Guid? effective = null, string path = "sample.json") => new
    {
        linkId = link, recordId = "record-" + link, role = "source", documentId = document ?? DocumentId,
        title = "签收", summary = (string?)null, revisionId = revision,
        versions = new
        {
            relativePath = path,
            pinned = new { revisionId = revision, kind = "formal", revisionOrdinal = version,
                formalVersion = version, localSequence = (int?)null },
            effective = new { revisionId = effective ?? RevisionId, kind = "formal", revisionOrdinal = 3,
                formalVersion = 3, localSequence = (int?)null },
        },
    };

    [TestMethod]
    [DataRow("both")]
    [DataRow("unselected")]
    [DataRow("mixed")]
    [DataRow("duplicate")]
    [DataRow("staged-change")]
    [DataRow("late-change")]
    [DataRow("wrong-grant")]
    [DataRow("cancel")]
    [DataRow("changed")]
    [DataRow("occupied")]
    [DataRow("nested")]
    [DataRow("partial")]
    [DataRow("missing")]
    [DataRow("workspace")]
    [DataRow("retired")]
    [DataRow("extra-path")]
    public async Task BatchRevisionExportUsesOnePickerAndReportsEachDistinctCopy(string scenario)
    {
        using var directory = new TemporaryDirectory();
        string leaf = WriteLeaf(directory.Path);
        string output = Directory.CreateDirectory(Path.Combine(directory.Path, "delivery")).FullName;
        string first = Path.Combine(output, "sample (V1).json");
        string second = Path.Combine(output, "sample (V2).json");
        if (scenario == "occupied") File.WriteAllText(second, "keep");
        if (scenario == "nested") Directory.CreateDirectory(second);
        var picker = new PausedExportPicker();
        var epochs = new FakeEpochLeaseSource();
        var otherDocument = Guid.Parse("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
        var otherHead = Guid.Parse("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
        bool separate = scenario is "mixed" or "duplicate" or "wrong-grant";
        int secondNumber = scenario == "duplicate" ? 1 : 2;
        var other = separate
            ? BatchPin("two", SecondPin, secondNumber, otherDocument, otherHead, "archive/sample.json")
            : BatchPin("two", SecondPin, secondNumber);
        var pins = new[] { BatchPin("one", PinnedId, 1), other, BatchPin("again", PinnedId, 1) };
        var reads = new List<string>();
        bool changed = false;
        using var gateway = Gateway(new RecordingHandler(request =>
        {
            using var message = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            var root = message.RootElement;
            string method = root.GetProperty("method").GetString()!;
            if (method == WorkspaceDocumentOsAdapter.QueryDocumentsMethod)
            {
                string summaries = FileDocumentSummary("sample.json", 3);
                if (separate)
                    summaries += "," + FileDocumentSummary("archive/sample.json", 3)
                        .Replace(DocumentId.ToString(), otherDocument.ToString(), StringComparison.Ordinal)
                        .Replace(RevisionId.ToString(), otherHead.ToString(), StringComparison.Ordinal);
                return RpcSuccess(root, DocumentQueryResult(summaries));
            }
            var args = root.GetProperty("params");
            if (method == ReadPins)
            {
                Assert.AreEqual("签收", args.GetProperty("recordScope").GetProperty("keyword").GetString());
                if (scenario == "late-change" && File.Exists(first)) changed = true;
                return RpcSuccess(root, JsonSerializer.Serialize(new
                {
                    tableId = "orders", offset = 0, total = pins.Length, version = "set-1", topologyRevision = 4,
                    items = changed ? [pins[0], BatchPin("two", PinnedId, 1), pins[2]] : pins,
                }));
            }
            bool materialize = method == WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod;
            string id = args.GetProperty("historicalRevisionId").GetString()!;
            Assert.IsTrue(id is PinnedId or SecondPin);
            bool otherFile = separate && id == SecondPin;
            Assert.AreEqual(otherFile ? otherDocument : DocumentId, args.GetProperty("documentId").GetGuid());
            Assert.AreEqual(otherFile ? otherHead : RevisionId, args.GetProperty("expectedEffectiveRevisionId").GetGuid());
            if (materialize)
            {
                Assert.IsTrue(args.GetProperty("historicalOnly").GetBoolean());
                reads.Add(id);
                if (scenario == "staged-change" && id == SecondPin) changed = true;
                using var grant = JsonDocument.Parse(DecodeGrant(request));
                string path = grant.RootElement.GetProperty("path").GetString()!;
                if (id != SecondPin || scenario != "missing")
                    File.WriteAllText(Path.Combine(path, "historical.content"), id == PinnedId ? "before" : "after");
            }
            else Assert.AreEqual(WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod, method);
            var pair = JsonNode.Parse(DiffPair(materialize, "application/json",
                before: id == PinnedId ? BeforeHash : AfterHash))!;
            pair["historicalRevisionId"] = id;
            if (otherFile)
            {
                pair["documentId"] = otherDocument;
                pair["effectiveRevisionId"] = otherHead;
            }
            if (materialize)
            {
                pair["historicalFormalVersion"] = id == PinnedId ? 1 : secondNumber;
                pair["historicalRevisionOrdinal"] = id == PinnedId ? 1 : secondNumber;
            }
            return RpcSuccess(root, pair.ToJsonString());
        }));
        using var adapter = Adapter(Path.Combine(directory.Path, "workspace"), gateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod, WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod,
                WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod, ReadPins], epochs,
            new ScriptedDiffEngine(() => throw new AssertFailedException("Unexpected comparison.")),
            Path.Combine(directory.Path, "sessions"), picker: picker);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        var entries = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries;
        string handle = entries.Single(item => item.RelativePath == "sample.json").EntryHandle;
        var selected = scenario == "unselected" ? new[] { pins[1] } : pins;
        string request = JsonSerializer.Serialize(new
        {
            action = "exportRevisions", version = "set-1", topologyRevision = 4,
            query = new { recordScope = new { tableId = "orders", keyword = "签收", filters = Array.Empty<object>() },
                labelFields = new[] { "name" }, offset = 0, limit = 50 },
            selections = selected.Select(pin => new
            {
                entryHandle = separate && pin == other && scenario != "wrong-grant"
                    ? entries.Single(item => item.RelativePath == "archive/sample.json").EntryHandle : handle,
                pin,
            }),
        });
        if (scenario == "extra-path") request = request[..^1] + ",\"folder\":\"untrusted\"}";
        using var next = RevisionAdapter(directory.Path, gateway, new FakeEpochLeaseSource(), new NoopActions());
        Task pending = controller.DispatchAsync(Request("document.transferRequested", "batch", request, WorkspaceScope()));
        if (scenario is not ("extra-path" or "wrong-grant"))
        {
            await Task.WhenAny(picker.Opened.Task, pending).WaitAsync(TimeSpan.FromSeconds(5));
            Assert.AreEqual(1, picker.Picks, JsonSerializer.Serialize(sink.Replies));
            Assert.IsEmpty(reads);
            changed = scenario == "changed";
            if (scenario == "retired") controller.SetWorkspace(next);
            if (scenario == "partial")
                epochs.BeforeUseCurrent = () =>
                {
                    if (File.Exists(first) && !File.Exists(second)) File.WriteAllText(second, "keep");
                };
            picker.Result.SetResult(scenario switch
            {
                "cancel" => null, "workspace" => Path.GetDirectoryName(leaf), _ => output,
            });
        }
        await pending;
        var reply = sink.Replies.Single();
        var result = JsonSerializer.SerializeToElement(reply.Payload);
        if (scenario is "both" or "mixed" or "unselected" or "cancel" or "partial" or "late-change")
        {
            Assert.AreEqual("document.actionCompleted", reply.Type, result.ToString());
            Assert.AreEqual("exportRevisions", result.GetProperty("action").GetString());
            Assert.AreEqual(scenario == "cancel", result.GetProperty("cancelled").GetBoolean());
            Assert.AreEqual(scenario switch { "both" or "mixed" => 2, "cancel" => 0, _ => 1 }, result.GetProperty("count").GetInt32());
            var items = result.GetProperty("items");
            Assert.AreEqual(scenario == "unselected" ? 1 : 2, items.GetArrayLength());
            if (scenario != "cancel")
            {
                string[] expected = scenario == "unselected" ? [SecondPin] : [PinnedId, SecondPin];
                CollectionAssert.AreEqual(expected, reads);
                Assert.AreEqual("delivered", items[0].GetProperty("status").GetString());
                Assert.AreEqual(expected[0], items[0].GetProperty("revisionId").GetString());
                Assert.AreEqual(Path.GetFileName(scenario == "unselected" ? second : first), items[0].GetProperty("fileName").GetString());
                if (scenario is "partial" or "late-change")
                {
                    Assert.AreEqual("notDelivered", items[1].GetProperty("status").GetString());
                    Assert.AreEqual(scenario == "partial" ? "DOCUMENT_EXPORT_OCCUPIED" : "DOCUMENT_PINS_CHANGED",
                        result.GetProperty("failure").GetString());
                }
            }
        }
        else
        {
            Assert.AreEqual("operation.failed", reply.Type, result.ToString());
            Assert.AreEqual(scenario switch
            {
                "extra-path" => "BAD_PAYLOAD",
                "changed" or "staged-change" or "wrong-grant" => "DOCUMENT_PINS_CHANGED",
                "duplicate" => "DOCUMENT_EXPORT_DUPLICATE",
                "retired" => "DOCUMENT_SESSION_STALE",
                "workspace" => "DOCUMENT_EXPORT_CONFLICT",
                "occupied" or "nested" => "DOCUMENT_EXPORT_OCCUPIED",
                _ => "DOCUMENT_REVISION_UNAVAILABLE",
            }, result.GetProperty("code").GetString());
        }
        Assert.AreEqual(scenario is "extra-path" or "wrong-grant" ? 0 : 1, picker.Picks);
        if (scenario is "both" or "mixed" or "partial" or "late-change") Assert.AreEqual("before", File.ReadAllText(first));
        if (scenario is "both" or "mixed" or "unselected") Assert.AreEqual("after", File.ReadAllText(second));
        if (scenario is "occupied" or "partial") Assert.AreEqual("keep", File.ReadAllText(second));
        if (scenario == "nested") Assert.IsTrue(Directory.Exists(second));
        Assert.HasCount(scenario switch
        {
            "both" or "mixed" or "partial" => 2,
            "unselected" or "occupied" or "nested" or "late-change" => 1,
            _ => 0,
        }, Directory.GetFileSystemEntries(output));
        Assert.AreEqual("local uncommitted changes", File.ReadAllText(leaf));
        Assert.AreEqual(epochs.LeaseCount, epochs.CompletedLeaseCount);
        if (Directory.Exists(Path.Combine(directory.Path, "sessions")))
            Assert.IsEmpty(Directory.GetFileSystemEntries(Path.Combine(directory.Path, "sessions")));
    }
}
