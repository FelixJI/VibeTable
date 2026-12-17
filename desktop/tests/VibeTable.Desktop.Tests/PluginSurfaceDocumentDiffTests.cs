using System.Text;
using System.Text.Json;
using VibeTable.Desktop.Services;
using VibeTable.Infrastructure.PocketBase;
using VibeTable.Workspace.Diff;

namespace VibeTable.Desktop.Tests;

public sealed partial class PluginSurfaceApiTests
{
    [TestMethod]
    public async Task DocumentDiffSeparatesOwnersCursorsAndBuiltInWindow()
    {
        using var workspace = new WorkspaceDocumentOsAdapterTests.PluginDiffWorkspace();
        using var f = new Fixture(documents: workspace.Documents);
        var revision = PluginPackageRevision.Create("C:/plugins/other", new string('b', 64));
        var other = f.Surfaces.Open(f.Context.ProjectKey, "com.example.other", revision, "ui/index.html");
        f.Surfaces.BindIdentity(other.SurfaceToken, f.Context, 1, "3.x", "1.0.0", "check", "read",
            "ui/index.html", installationId: "other-installation");
        async Task<JsonElement> OtherCall(string method, object args)
        {
            string wire = f.Wire(method, JsonSerializer.Serialize(args), other.SurfaceToken);
            return JsonDocument.Parse(await f.Api.HandleAsync(other.SurfaceToken, other.DocumentUri.AbsoluteUri, wire)).RootElement.Clone();
        }

        var opened = await f.Call("documentDiff.open", workspace.OpenParams);
        Guid id = opened.GetProperty("result").GetProperty("sessionId").GetGuid();
        Assert.AreEqual("text", opened.GetProperty("result").GetProperty("format").GetString());
        var otherOpened = await OtherCall("documentDiff.open", JsonDocument.Parse(workspace.OpenParams).RootElement);
        Guid otherId = otherOpened.GetProperty("result").GetProperty("sessionId").GetGuid();

        workspace.Documents.CloseDiffSession(id);
        workspace.Documents.CloseDiffSessions();
        var page = (await f.Call("documentDiff.page", JsonSerializer.Serialize(new { sessionId = id, limit = 1 }))).GetProperty("result");
        var change = page.GetProperty("changes")[0];
        Assert.IsFalse(change.TryGetProperty("source", out _));
        Assert.IsFalse(change.TryGetProperty("sourceContext", out _));
        string cursor = page.GetProperty("nextCursor").GetString()!;
        Assert.AreEqual("plugin_session_stale", Code(await OtherCall("documentDiff.page", new { sessionId = id })));
        Assert.AreEqual("plugin_session_stale", Code(await OtherCall("documentDiff.close", new { sessionId = id })));
        Assert.AreEqual("plugin_capability_invalid", Code(await OtherCall("documentDiff.page", new { sessionId = otherId, cursor })));
        var bad = new { sessionId = otherId, changeId = change.GetProperty("changeId").GetGuid(), side = "after" };
        Assert.AreEqual("plugin_capability_invalid", Code(await OtherCall("documentDiff.context", bad)));
        var request = new { sessionId = id, bad.changeId, side = "after", maxCharacters = 3000 };
        var context = (await f.Call("documentDiff.context", JsonSerializer.Serialize(request))).GetProperty("result");
        Assert.AreEqual("available", context.GetProperty("status").GetString());
        Assert.AreEqual(new string('Y', 3000), context.GetProperty("text").GetString());
        Assert.IsTrue(context.GetProperty("truncated").GetBoolean());
        Assert.AreEqual(1, context.GetProperty("sourceRange").GetProperty("startLine").GetInt32());
        Assert.AreEqual(3, context.GetProperty("sourceRange").GetProperty("lineCount").GetInt32());
        var beforeRequest = new { sessionId = id, bad.changeId, side = "before", maxCharacters = 2 };
        var before = (await f.Call("documentDiff.context", JsonSerializer.Serialize(beforeRequest))).GetProperty("result");
        Assert.AreEqual("ol", before.GetProperty("text").GetString());
        Assert.AreEqual(1, before.GetProperty("sourceRange").GetProperty("startLine").GetInt32());
        Assert.AreEqual(2, before.GetProperty("sourceRange").GetProperty("lineCount").GetInt32());
        Assert.AreEqual(workspace.EffectiveRevisionId, context.GetProperty("revisionId").GetGuid());
        Assert.AreEqual(JsonValueKind.Null, (await f.Call("documentDiff.page", JsonSerializer.Serialize(new { sessionId = id, cursor })))
            .GetProperty("result").GetProperty("nextCursor").ValueKind);

        f.Surfaces.CloseForInstallation(other.ProjectKey, other.PluginId);
        Assert.AreEqual(1, workspace.OperationCount);
        var closed = await f.Call("documentDiff.close", JsonSerializer.Serialize(new { sessionId = id }));
        Assert.IsTrue(closed.GetProperty("result").GetProperty("released").GetBoolean());
        Assert.AreEqual(0, workspace.OperationCount);
    }

    [TestMethod]
    public async Task DocumentDiffConcurrentContextReadsKeepRevisionChecksInSequence()
    {
        using var workspace = new WorkspaceDocumentOsAdapterTests.PluginDiffWorkspace();
        using var f = new Fixture(documents: workspace.Documents);
        var opened = await f.Call("documentDiff.open", workspace.OpenParams);
        var sessionId = opened.GetProperty("result").GetProperty("sessionId").GetGuid();
        var page = await f.Call("documentDiff.page", JsonSerializer.Serialize(new { sessionId }));
        var changeId = page.GetProperty("result").GetProperty("changes")[0].GetProperty("changeId").GetGuid();
        var (binding, coordinator) = workspace.Documents.BindPluginDiff(f.Context);
        Task<object> Read(bool before) =>
            coordinator.ReadChangeContextAsync(binding, sessionId, changeId, before, 100, CancellationToken.None);

        // Suspend the first read after it has captured its assertion sequence but before
        // it enters the gateway. The other side can now overtake it on an unordered host.
        Task<object>? after = null;
        int captures = 0;
        workspace.AfterCapture = () =>
        {
            if (++captures == 2) after = Read(false);
        };
        var before = Read(true);
        Assert.IsNotNull(after);
        await Task.WhenAll(before, after);
        var sequences = workspace.AssertionSequences.ToArray();
        CollectionAssert.AreEqual(sequences.Order().ToArray(), sequences);
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task CancelledOpenReclaimsTheComparisonEvenWhenDeliveryHasFinished(bool afterDelivery)
    {
        using var workspace = new WorkspaceDocumentOsAdapterTests.PluginDiffWorkspace();
        using var f = new Fixture(documents: workspace.Documents);
        string wire = f.Wire("documentDiff.open", workspace.OpenParams);
        string requestId = JsonDocument.Parse(wire).RootElement.GetProperty("requestId").GetString()!;
        var reached = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        int checks = 0;
        f.Http.OnCall = async (call, _) =>
        {
            if (!afterDelivery && call.GetProperty("method").GetString() == "context.read" && ++checks == 2)
            {
                reached.TrySetResult();
                await resume.Task;
            }
        };
        var opening = f.Api.HandleAsync(f.Surface.SurfaceToken, f.Source, wire);
        try
        {
            if (afterDelivery)
                Assert.IsTrue(JsonDocument.Parse(await opening).RootElement.TryGetProperty("result", out _));
            else
                await reached.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.AreEqual(1, workspace.OperationCount);
            await f.Call("request.cancel", JsonSerializer.Serialize(new { requestId }));
        }
        finally { resume.TrySetResult(); }
        if (!afterDelivery) Assert.AreEqual("plugin_cancel_requested", Code(await opening));
        Assert.AreEqual(0, workspace.OperationCount);
    }

    [TestMethod]
    [DataRow("expire", "plugin_session_stale")]
    [DataRow("revision", "plugin_session_stale")]
    [DataRow("close", "plugin_session_stale")]
    [DataRow("cancel", "plugin_cancel_requested")]
    [DataRow("workspace", "plugin_session_stale")]
    public async Task DocumentDiffRejectsInterruptedReadsBeforeDelivery(string interruption, string expected)
    {
        using var workspace = new WorkspaceDocumentOsAdapterTests.PluginDiffWorkspace();
        using var f = new Fixture(documents: workspace.Documents);
        var clock = new ManualTimeProvider();
        f.Api.DocumentDiffClock = clock;
        var open = (await f.Call("documentDiff.open", workspace.OpenParams)).GetProperty("result");
        var args = JsonSerializer.Serialize(new { sessionId = open.GetProperty("sessionId").GetGuid() });
        string wire = f.Wire("documentDiff.page", args);
        string requestId = JsonDocument.Parse(wire).RootElement.GetProperty("requestId").GetString()!;
        var reached = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        int checks = 0;
        f.Http.OnCall = async (call, _) =>
        {
            if (call.GetProperty("method").GetString() == "context.read" && ++checks == 2)
            {
                reached.TrySetResult();
                await resume.Task;
            }
        };
        Task<string> reading = f.Api.HandleAsync(f.Surface.SurfaceToken, f.Source, wire);
        try
        {
            await reached.Task.WaitAsync(TimeSpan.FromSeconds(5));
            switch (interruption)
            {
                case "expire": clock.Advance(TimeSpan.FromMinutes(5)); break;
                case "revision": workspace.CurrentRevision = false; break;
                case "workspace": workspace.Documents.RotateCapabilityEpoch(); break;
                case "close": await f.Call("documentDiff.close", args); break;
                case "cancel": await f.Call("request.cancel", JsonSerializer.Serialize(new { requestId })); break;
            }
        }
        finally { resume.TrySetResult(); }
        Assert.AreEqual(expected, Code(await reading));
        Assert.AreEqual("plugin_session_stale", Code(await f.Call("documentDiff.page", args)));
        Assert.AreEqual(0, workspace.OperationCount);
    }
}

public sealed partial class WorkspaceDocumentOsAdapterTests
{
    internal sealed class PluginDiffWorkspace : IDisposable
    {
        private readonly TemporaryDirectory _root = new();
        private readonly WorkspaceV2HttpGateway _gateway;
        private readonly FakeEpochLeaseSource _epochs = new();
        internal Action? AfterCapture { set => _epochs.AfterCapture = value; }
        internal System.Collections.Concurrent.ConcurrentQueue<ulong> AssertionSequences { get; } = new();
        internal bool CurrentRevision { get; set; } = true;
        internal WorkspaceDocumentOsAdapter Documents { get; }
        internal Guid EffectiveRevisionId => RevisionId;
        internal int OperationCount => Directory.EnumerateDirectories(Path.Combine(_root.Path, "sessions")).Count();
        internal string OpenParams => JsonSerializer.Serialize(new { documentId = DocumentId,
            historicalRevisionId = "44444444-4444-4444-8444-444444444444", effectiveRevisionId = RevisionId });

        internal PluginDiffWorkspace()
        {
            string before = "intro\nold\nold second\nsame\nold tail";
            string after = "intro\n" + new string('Y', 3200) + "\nnew second\nnew third\nsame\nnew tail";
            // The materialization API returns authority-produced digests of both synthetic revisions.
            static string RevisionHash(string text) => "sha256:" + Convert.ToHexStringLower(
                System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(text)));
            string beforeHash = RevisionHash(before), afterHash = RevisionHash(after);
            _gateway = Gateway(new RecordingHandler(request =>
            {
                using var body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
                var root = body.RootElement;
                bool materialize;
                switch (root.GetProperty("method").GetString())
                {
                    case WorkspaceDocumentOsAdapter.QueryDocumentsMethod:
                        return RpcSuccess(root, DocumentQueryResult(FileDocumentSummary("notes.txt", 2)));
                    case WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod:
                        materialize = true;
                        using (var grant = JsonDocument.Parse(DecodeGrant(request)))
                        {
                            string path = grant.RootElement.GetProperty("path").GetString()!;
                            File.WriteAllText(Path.Combine(path, "historical.content"), before);
                            File.WriteAllText(Path.Combine(path, "effective.content"), after);
                        }
                        break;
                    case WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod:
                        AssertionSequences.Enqueue(root.GetProperty("wire").GetProperty("sequence").GetUInt64());
                        materialize = false;
                        break;
                    default: throw new AssertFailedException(root.GetRawText());
                }
                var pair = DiffPair(materialize).Replace(BeforeHash, beforeHash).Replace(AfterHash, afterHash);
                if (!CurrentRevision) pair = pair.Replace("\"stable\":true", "\"stable\":false");
                return RpcSuccess(root, pair);
            }));
            Documents = Adapter(_root.Path, _gateway, [WorkspaceDocumentOsAdapter.QueryDocumentsMethod,
                WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod, WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod],
                _epochs, new DocumentDiffEngine(), Path.Combine(_root.Path, "sessions"));
        }

        public void Dispose()
        {
            Documents.Dispose();
            _gateway.Dispose();
            _root.Dispose();
        }
    }
}
