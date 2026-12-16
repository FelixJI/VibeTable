using System.Text;
using System.Text.Json;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

public sealed partial class WorkspaceDocumentOsAdapterTests
{
    private const string PinnedId = "44444444-4444-4444-8444-444444444444";

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task RevisionOpenUsesOnlyTheVerifiedHistoricalBytesEvenWhenCurrentlyEffective(bool sameRevision)
    {
        using var directory = new TemporaryDirectory();
        string leaf = WriteLeaf(directory.Path);
        var actions = new RecordingDocumentActions();
        var epochs = new FakeEpochLeaseSource();
        var calls = new List<string>();
        using var gateway = Gateway(RevisionHandler(calls, sameRevision ? "same" : "different"));
        using var adapter = RevisionAdapter(directory.Path, gateway, epochs, actions);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        string handle = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries.Single().EntryHandle;
        string revisionId = sameRevision ? RevisionId.ToString("D") : PinnedId;

        await controller.DispatchAsync(Request("document.openRequested", "pinned",
            RevisionPayload(handle, revisionId), WorkspaceScope()));

        var reply = sink.Replies.Single();
        Assert.AreEqual("document.actionCompleted", reply.Type, JsonSerializer.Serialize(reply.Payload));
        Assert.IsTrue(JsonElement.DeepEquals(JsonSerializer.SerializeToElement(new { entryHandle = handle, action = "open" }),
            JsonSerializer.SerializeToElement(reply.Payload)));
        CollectionAssert.AreEqual(new[] { WorkspaceDocumentOsAdapter.QueryDocumentsMethod,
            WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod, WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod }, calls);
        Assert.AreEqual(epochs.LeaseCount, epochs.CompletedLeaseCount);
        (string action, string copy) = actions.Executed.Single();
        Assert.AreEqual("open", action);
        Assert.AreEqual($"revision.{Guid.Parse(revisionId):N}.json", Path.GetFileName(copy));
        Assert.AreEqual("output", Directory.GetParent(copy)!.Name);
        Assert.AreEqual(sameRevision ? "after" : "before", File.ReadAllText(copy));
        Assert.IsTrue(new FileInfo(copy).IsReadOnly);
        Assert.IsEmpty(Directory.GetFiles(Path.Combine(Directory.GetParent(copy)!.Parent!.FullName, "input")));
        Assert.AreEqual("local uncommitted changes", File.ReadAllText(leaf));
        Assert.IsFalse(new FileInfo(leaf).IsReadOnly);
        controller.RotateCapabilityEpoch();
        Assert.IsFalse(File.Exists(copy));
        Assert.IsEmpty(Directory.GetFileSystemEntries(Path.Combine(directory.Path, "sessions")));
    }

    [TestMethod]
    [DataRow("deleted")]
    [DataRow("wrong-owner")]
    [DataRow("wrong-revision")]
    [DataRow("same-different-hashes")]
    [DataRow("missing-history")]
    [DataRow("corrupt-history")]
    [DataRow("corrupt-effective")]
    [DataRow("changed-during-assert")]
    [DataRow("stale")]
    [DataRow("retired")]
    [DataRow("revoked")]
    [DataRow("unsafe-extension")]
    [DataRow("unsafe-mime")]
    public async Task RevisionOpenFailureNeverFallsBackToTheLiveFile(string scenario)
    {
        using var directory = new TemporaryDirectory();
        string leaf = WriteLeaf(directory.Path, scenario);
        var actions = new RecordingDocumentActions();
        var epochs = new FakeEpochLeaseSource();
        var calls = new List<string>();
        using var gateway = Gateway(RevisionHandler(calls, scenario));
        using var adapter = RevisionAdapter(directory.Path, gateway, epochs, actions);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        string handle = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries.Single().EntryHandle;
        if (scenario == "retired") epochs.BeforeUseCurrent = () => epochs.Current = false;
        if (scenario == "revoked") epochs.BeforeUseCurrent = controller.RotateCapabilityEpoch;
        string revisionId = scenario == "same-different-hashes" ? RevisionId.ToString("D") : PinnedId;
        await controller.DispatchAsync(Request("document.openRequested", "pinned",
            RevisionPayload(handle, revisionId), WorkspaceScope()));

        var reply = sink.Replies.Single();
        Assert.AreEqual("operation.failed", reply.Type);
        string expectedCode = scenario is "unsafe-extension" or "unsafe-mime"
            ? "DOCUMENT_REVISION_TYPE_UNSUPPORTED" : "DOCUMENT_REVISION_UNAVAILABLE";
        Assert.AreEqual(expectedCode, JsonSerializer.SerializeToElement(reply.Payload).GetProperty("code").GetString());
        Assert.IsFalse(JsonSerializer.Serialize(reply.Payload).Contains("private-path", StringComparison.Ordinal));
        Assert.IsEmpty(actions.Executed);
        Assert.AreEqual("local uncommitted changes", File.ReadAllText(leaf));
        Assert.IsEmpty(Directory.GetFileSystemEntries(Path.Combine(directory.Path, "sessions")));
        Assert.AreEqual(epochs.LeaseCount, epochs.CompletedLeaseCount);
        if (scenario is "retired" or "revoked" or "stale")
            Assert.AreEqual(WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod, calls.Last());
    }

    [TestMethod]
    public async Task RevisionOpenRejectsAmbiguousPayloadsWrongWorkspaceWrongDocumentAndStaleHandlesBeforeMaterializing()
    {
        using var directory = new TemporaryDirectory();
        WriteLeaf(directory.Path);
        var actions = new RecordingDocumentActions();
        var calls = new List<string>();
        using var gateway = Gateway(RevisionHandler(calls, "different"));
        using var adapter = RevisionAdapter(directory.Path, gateway, new FakeEpochLeaseSource(), actions);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        string handle = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries.Single().EntryHandle;
        string valid = RevisionPayload(handle, PinnedId);
        foreach (string invalid in new[]
        {
            JsonSerializer.Serialize(new { entryHandle = handle, revisionId = PinnedId }),
            JsonSerializer.Serialize(new { entryHandle = handle, mode = (string?)null }),
            JsonSerializer.Serialize(new { entryHandle = handle, mode = "revision", documentId = DocumentId }),
            JsonSerializer.Serialize(new { entryHandle = handle, mode = "revision", documentId = DocumentId, revisionId = (string?)null }),
            valid.Replace("revision\"", "chooseApplication\""), valid.Replace("revision\"", "unknown\""),
            valid.Replace(PinnedId, Guid.Empty.ToString("D")), valid.Replace(PinnedId, " " + PinnedId),
            valid.Replace(DocumentId.ToString("D"), "bad"), valid[..^1] + ",\"path\":\"private-path\"}",
            valid[..^1] + ",\"mode\":\"revision\"}",
        })
        {
            await controller.DispatchAsync(Request("document.openRequested", "invalid", invalid, WorkspaceScope()));
            Assert.AreEqual("BAD_PAYLOAD", LastCode(), invalid);
        }
        await controller.DispatchAsync(Request("document.openRequested", "missing", valid));
        Assert.AreEqual("BAD_WORKSPACE_SCOPE", LastCode());
        await controller.DispatchAsync(Request("document.openRequested", "other", valid,
            WorkspaceScope() with { WorkspaceId = Guid.NewGuid() }));
        Assert.AreEqual("DOCUMENT_SESSION_STALE", LastCode());
        await controller.DispatchAsync(Request("document.openRequested", "old", valid,
            WorkspaceScope() with { SessionEpoch = 6 }));
        Assert.AreEqual("DOCUMENT_SESSION_STALE", LastCode());
        await controller.DispatchAsync(Request("document.openRequested", "mismatch",
            valid.Replace(DocumentId.ToString("D"), Guid.NewGuid().ToString("D")), WorkspaceScope()));
        Assert.AreEqual("DOCUMENT_REVISION_UNAVAILABLE", LastCode());
        controller.RotateCapabilityEpoch();
        await controller.DispatchAsync(Request("document.openRequested", "expired", valid, WorkspaceScope()));
        Assert.AreEqual("DOCUMENT_HANDLE_INVALID", LastCode());
        Assert.IsEmpty(actions.Executed);
        CollectionAssert.AreEqual(new[] { WorkspaceDocumentOsAdapter.QueryDocumentsMethod }, calls);

        string? LastCode() => JsonSerializer.SerializeToElement(sink.Replies.Last().Payload).GetProperty("code").GetString();
    }

    [TestMethod]
    public async Task RevisionOpenTestModeObservesRealShellInputsWithoutLaunchingApplicationsOrReturningBytes()
    {
        using var directory = new TemporaryDirectory();
        WriteLeaf(directory.Path);
        var shell = new RecordingDocumentActions();
        var actions = new TestModeLocalDocumentActions(directory.Path, () => null, shell);
        using var gateway = Gateway(RevisionHandler([], "different"));
        using var adapter = RevisionAdapter(directory.Path, gateway, new FakeEpochLeaseSource(), actions);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        string handle = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries.Single().EntryHandle;
        string arm = Path.Combine(directory.Path, "document-open-arm.txt");
        string result = Path.Combine(directory.Path, "document-open-result.json");
        foreach (string mode in new[] { "revision", "default", "chooseApplication" })
        {
            bool pinned = mode == "revision";
            Guid operationId = Guid.NewGuid();
            File.WriteAllText(arm, operationId.ToString("D"));
            string payload = mode switch
            {
                "revision" => RevisionPayload(handle, PinnedId),
                "chooseApplication" => JsonSerializer.Serialize(new { entryHandle = handle, mode }),
                _ => JsonSerializer.Serialize(new { entryHandle = handle }),
            };
            await controller.DispatchAsync(Request("document.openRequested", "observe", payload, WorkspaceScope()));
            var reply = sink.Replies.Last();
            Assert.AreEqual("document.actionCompleted", reply.Type, JsonSerializer.Serialize(reply.Payload));
            Assert.IsFalse(JsonSerializer.Serialize(reply.Payload).Contains("bytesBase64", StringComparison.Ordinal));
            Assert.IsFalse(File.Exists(arm));
            using var evidence = JsonDocument.Parse(File.ReadAllText(result));
            JsonElement observation = evidence.RootElement;
            Assert.AreEqual(operationId, observation.GetProperty("operationId").GetGuid());
            Assert.AreEqual(Environment.ProcessId, observation.GetProperty("hostProcessId").GetInt32());
            Assert.AreEqual(mode == "chooseApplication" ? mode : "open", observation.GetProperty("action").GetString());
            Assert.AreEqual(pinned, observation.GetProperty("readOnly").GetBoolean());
            CollectionAssert.AreEqual(Encoding.UTF8.GetBytes(pinned ? "before" : "local uncommitted changes"),
                observation.GetProperty("bytesBase64").GetBytesFromBase64());
        }
        await controller.DispatchAsync(Request("document.openRequested", "unarmed", RevisionPayload(handle, PinnedId), WorkspaceScope()));
        Assert.AreEqual("operation.failed", sink.Replies.Last().Type);
        Assert.IsEmpty(shell.Executed);
    }

    [TestMethod]
    public void RevisionOpenTestModePreservesOnlyTheSeparatelyArmedNativeJourney()
    {
        using var directory = new TemporaryDirectory();
        var shell = new RecordingDocumentActions();
        string native = Path.Combine(directory.Path, $"document-native-{Guid.NewGuid():D}.txt");
        var actions = new TestModeLocalDocumentActions(directory.Path, () => native, shell);
        actions.Open(native);
        Assert.ThrowsExactly<FileNotFoundException>(() => actions.Open(Path.Combine(directory.Path, "other.txt")));
        CollectionAssert.AreEqual(new[] { ("open", native) }, shell.Executed);
    }

    [TestMethod]
    public async Task RevisionOpenProtectsBusyCopiesUntilTheBrokerCanCleanThem()
    {
        using var directory = new TemporaryDirectory();
        using var broker = new DocumentDiffArtifactBroker(directory.Path);
        using var operation = broker.CreateOperation(Guid.NewGuid(), WorkspaceId, 7);
        File.WriteAllText(operation.HistoricalInputPath, "before");
        File.WriteAllText(operation.EffectiveInputPath, "after");
        string copy = operation.PrepareArtifact(DocumentDiffArtifactKind.RevisionCopy, "revision.txt");
        await using (var inputs = await operation.OpenVerifiedInputsAsync(BeforeHash, AfterHash, CancellationToken.None))
        {
            inputs.ConfirmSourceStable();
            operation.Complete(Guid.NewGuid());
        }
        using (File.OpenRead(copy))
        {
            broker.CloseRevisionCopies();
            Assert.IsTrue(new FileInfo(copy).IsReadOnly);
        }
        broker.CleanupExpired();
        Assert.IsFalse(File.Exists(copy));
    }

    private static string RevisionPayload(string entryHandle, string revisionId)
        => JsonSerializer.Serialize(new { entryHandle, mode = "revision", documentId = DocumentId, revisionId });

    private static string WriteLeaf(string root, string scenario = "different")
    {
        string folder = Directory.CreateDirectory(Path.Combine(root, "workspace", "files")).FullName;
        string path = Path.Combine(folder, scenario == "unsafe-extension" ? "sample.url" : "sample.json");
        File.WriteAllText(path, "local uncommitted changes");
        return path;
    }

    private static WorkspaceDocumentOsAdapter RevisionAdapter(string root, WorkspaceV2HttpGateway gateway,
        FakeEpochLeaseSource epochs, ILocalDocumentActions actions)
        => Adapter(Path.Combine(root, "workspace"), gateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod, WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod,
                WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod], epochs,
            new ScriptedDiffEngine(() => throw new AssertFailedException("Opening must not compare.")),
            Path.Combine(root, "sessions"), actions: actions);

    private static RecordingHandler RevisionHandler(List<string> calls, string scenario)
        => new(request =>
        {
            using var body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            JsonElement root = body.RootElement;
            string method = root.GetProperty("method").GetString()!;
            calls.Add(method);
            if (method == WorkspaceDocumentOsAdapter.QueryDocumentsMethod)
                return RpcSuccess(root, DocumentQueryResult(FileDocumentSummary(
                    scenario == "unsafe-extension" ? "sample.url" : "sample.json", 3)));
            bool same = scenario is "same" or "same-different-hashes";
            string historical = same ? RevisionId.ToString("D") : PinnedId;
            JsonElement parameters = root.GetProperty("params");
            Assert.AreEqual(DocumentId, parameters.GetProperty("documentId").GetGuid());
            Assert.AreEqual(historical, parameters.GetProperty("historicalRevisionId").GetString());
            Assert.AreEqual(RevisionId, parameters.GetProperty("expectedEffectiveRevisionId").GetGuid());
            bool materialize = method == WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod;
            if (materialize)
            {
                using var grant = JsonDocument.Parse(DecodeGrant(request));
                Assert.AreEqual(parameters.GetProperty("pathGrant").GetString(), grant.RootElement.GetProperty("grantId").GetString());
                Assert.AreEqual("document-diff-materialize", grant.RootElement.GetProperty("purpose").GetString());
                string destination = grant.RootElement.GetProperty("path").GetString()!;
                Assert.AreEqual("input", Path.GetFileName(destination));
                if (scenario == "deleted") return Json(JsonSerializer.Serialize(new
                {
                    jsonrpc = "2.0", id = root.GetProperty("id"), wire = root.GetProperty("wire"),
                    error = new { code = "filehistory.document_deleted", message = "private-path", retryable = false },
                }));
                if (scenario != "missing-history")
                    File.WriteAllText(Path.Combine(destination, "historical.content"),
                        scenario == "corrupt-history" ? "tamper" : scenario == "same" ? "after" : "before");
                File.WriteAllText(Path.Combine(destination, "effective.content"), scenario == "corrupt-effective" ? "error" : "after");
            }
            else
            {
                Assert.AreEqual(WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod, method);
                Assert.AreEqual(same ? AfterHash : BeforeHash, parameters.GetProperty("expectedHistoricalContentHash").GetString());
                Assert.AreEqual(AfterHash, parameters.GetProperty("expectedEffectiveContentHash").GetString());
            }
            string result = DiffPair(materialize).Replace(PinnedId, historical);
            return RpcSuccess(root, scenario switch
            {
                "same" => result.Replace(BeforeHash, AfterHash),
                "wrong-owner" => result.Replace(DocumentId.ToString("D"), Guid.NewGuid().ToString("D")),
                "wrong-revision" => result.Replace(PinnedId, Guid.NewGuid().ToString("D")),
                "unsafe-mime" => result.Replace("text/plain", "application/x-msdownload"),
                "stale" => result.Replace("\"stable\":true", "\"stable\":false"),
                "changed-during-assert" when !materialize => result.Replace(BeforeHash, AfterHash),
                _ => result,
            });
        });
}
