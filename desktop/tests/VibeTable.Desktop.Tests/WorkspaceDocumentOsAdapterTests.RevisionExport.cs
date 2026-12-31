using System.Text.Json;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

public sealed partial class WorkspaceDocumentOsAdapterTests
{
    private static string ExportRevisionPayload(string handle, string revisionId = PinnedId)
        => JsonSerializer.Serialize(new { action = "exportRevision", entryHandle = handle, documentId = DocumentId, revisionId });

    [TestMethod]
    [DataRow("different", "sample (V1).json", "before")]
    [DataRow("same", "sample (V2).json", "after")]
    [DataRow("renamed", "sample (V1).pdf", "before")]
    [DataRow("draft", "sample (r8).json", "before")]
    [DataRow("no-disk", "sample (V1).json", "before")]
    public async Task RevisionExportDeliversThePinAndKeepsLocalEdits(string scenario, string fileName, string expected)
    {
        using var directory = new TemporaryDirectory();
        string leaf = WriteLeaf(directory.Path);
        if (scenario == "no-disk") File.Delete(leaf);
        string output = Directory.CreateDirectory(Path.Combine(directory.Path, "delivery")).FullName;
        var picker = new RecordingPicker { Selected = output };
        var actions = new RecordingDocumentActions();
        var epochs = new FakeEpochLeaseSource();
        var calls = new List<string>();
        using var gateway = Gateway(RevisionHandler(calls, scenario,
            targetMime: scenario == "renamed" ? "application/pdf" : "application/json"));
        using var adapter = RevisionAdapter(directory.Path, gateway, epochs, actions, picker);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        string handle = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries.Single().EntryHandle;
        string revision = scenario == "same" ? RevisionId.ToString("D") : PinnedId;
        await controller.DispatchAsync(Request("document.transferRequested", "pin",
            ExportRevisionPayload(handle, revision), WorkspaceScope()));

        var reply = sink.Replies.Single();
        Assert.AreEqual("document.actionCompleted", reply.Type, JsonSerializer.Serialize(reply.Payload));
        Assert.IsTrue(JsonElement.DeepEquals(JsonSerializer.SerializeToElement(new
        {
            action = "exportRevision", entryHandle = handle, revisionId = revision, count = 1, fileName,
        }), JsonSerializer.SerializeToElement(reply.Payload)));
        Assert.AreEqual(DocumentFilePickPurpose.ExportFolder, picker.Last.Purpose);
        Assert.IsEmpty(actions.Executed);
        Assert.AreEqual(epochs.LeaseCount, epochs.CompletedLeaseCount);
        Assert.IsEmpty(Directory.GetFileSystemEntries(Path.Combine(directory.Path, "sessions")));
        controller.RotateCapabilityEpoch();
        Assert.AreEqual(Path.Combine(output, fileName), Directory.GetFileSystemEntries(output).Single());
        Assert.AreEqual(expected, File.ReadAllText(Path.Combine(output, fileName)));
        if (scenario == "no-disk") Assert.IsFalse(File.Exists(leaf));
        else Assert.AreEqual("local uncommitted changes", File.ReadAllText(leaf));
    }

    [TestMethod]
    public async Task RevisionExportRejectsReentryAndDiscardsFolderChosenForRetiredWorkspace()
    {
        using var directory = new TemporaryDirectory();
        WriteLeaf(directory.Path);
        string output = Directory.CreateDirectory(Path.Combine(directory.Path, "delivery")).FullName;
        var picker = new PausedExportPicker();
        var calls = new List<string>();
        using var gateway = Gateway(RevisionHandler(calls, "different"));
        using var adapter = RevisionAdapter(directory.Path, gateway, new FakeEpochLeaseSource(), new NoopActions(), picker);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        string handle = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries.Single().EntryHandle;
        string payload = ExportRevisionPayload(handle);
        Task pending = controller.DispatchAsync(Request("document.transferRequested", "first", payload, WorkspaceScope()));
        Assert.IsFalse(pending.IsCompleted);
        await controller.DispatchAsync(Request("document.transferRequested", "duplicate", payload, WorkspaceScope()));
        Assert.AreEqual(1, picker.Picks);
        AssertFailure("duplicate", "DOCUMENT_EXPORT_BUSY");

        using var next = RevisionAdapter(directory.Path, gateway, new FakeEpochLeaseSource(), new NoopActions());
        controller.SetWorkspace(next);
        picker.Result.SetResult(output);
        await pending;
        AssertFailure("first", "DOCUMENT_SESSION_STALE");
        Assert.HasCount(2, sink.Replies);
        Assert.AreEqual(WorkspaceDocumentOsAdapter.QueryDocumentsMethod, calls.Single());
        Assert.IsEmpty(Directory.GetFileSystemEntries(output));

        void AssertFailure(string id, string code)
        {
            var reply = sink.Replies.Single(item => item.RequestId == id);
            Assert.AreEqual("operation.failed", reply.Type);
            Assert.AreEqual(code, JsonSerializer.SerializeToElement(reply.Payload).GetProperty("code").GetString());
        }
    }

    private sealed class PausedExportPicker : ILocalDocumentFilePicker
    {
        public TaskCompletionSource<string?> Result { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Opened { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public int Picks { get; private set; }

        public Task<string?> PickFileAsync(DocumentFilePickPurpose purpose, string? suggestedFileName,
            CancellationToken token)
        {
            Picks++;
            Opened.TrySetResult();
            return Picks == 1 ? Result.Task : Task.FromResult<string?>(null);
        }
    }

    [TestMethod]
    [DataRow("cancel", null)]
    [DataRow("occupied", "DOCUMENT_EXPORT_OCCUPIED")]
    [DataRow("late-occupied", "DOCUMENT_EXPORT_OCCUPIED")]
    [DataRow("workspace", "DOCUMENT_EXPORT_CONFLICT")]
    [DataRow("replica", "DOCUMENT_EXPORT_CONFLICT")]
    [DataRow("corrupt-history", "DOCUMENT_REVISION_UNAVAILABLE")]
    [DataRow("changed-during-assert", "DOCUMENT_REVISION_UNAVAILABLE")]
    [DataRow("retired", "DOCUMENT_REVISION_UNAVAILABLE")]
    [DataRow("unsafe-mime", "DOCUMENT_REVISION_TYPE_UNSUPPORTED")]
    [DataRow("path", "BAD_PAYLOAD")]
    public async Task RevisionExportDoesNotReplaceOrDeliverAnotherFile(string scenario, string? code)
    {
        using var directory = new TemporaryDirectory();
        string leaf = WriteLeaf(directory.Path);
        string output = Directory.CreateDirectory(Path.Combine(directory.Path, "delivery")).FullName;
        var picker = new RecordingPicker
        {
            Selected = scenario switch { "workspace" => Path.GetDirectoryName(leaf), "cancel" => null, _ => output },
        };
        if (scenario == "occupied") File.WriteAllText(Path.Combine(output, "Sample (V1).JSON"), "keep");
        var calls = new List<string>();
        var epochs = new FakeEpochLeaseSource();
        using var gateway = Gateway(RevisionHandler(calls, scenario));
        using var adapter = RevisionAdapter(directory.Path, gateway, epochs, new NoopActions(), picker,
            replicaRoot: scenario == "replica" ? output : null);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        string handle = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries.Single().EntryHandle;
        if (scenario == "retired") epochs.BeforeUseCurrent = () => epochs.Current = false;
        if (scenario == "late-occupied")
            epochs.BeforeUseCurrent = () => File.WriteAllText(Path.Combine(output, "sample (V1).json"), "keep");
        string payload = ExportRevisionPayload(handle);
        if (scenario == "path") payload = payload[..^1] + ",\"folder\":\"untrusted\"}";
        await controller.DispatchAsync(Request("document.transferRequested", "pin", payload, WorkspaceScope()));

        var reply = sink.Replies.Single();
        JsonElement result = JsonSerializer.SerializeToElement(reply.Payload);
        if (code is null)
        {
            Assert.AreEqual("document.actionCompleted", reply.Type);
            Assert.AreEqual(0, result.GetProperty("count").GetInt32());
            Assert.AreEqual(JsonValueKind.Null, result.GetProperty("fileName").ValueKind);
        }
        else
        {
            Assert.AreEqual("operation.failed", reply.Type);
            Assert.AreEqual(code, result.GetProperty("code").GetString());
        }
        if (scenario is "cancel" or "workspace" or "replica" or "path") Assert.HasCount(1, calls);
        if (scenario is "occupied" or "late-occupied")
            Assert.AreEqual("keep", File.ReadAllText(Directory.GetFileSystemEntries(output).Single()));
        else Assert.IsEmpty(Directory.GetFileSystemEntries(output));
        Assert.AreEqual(leaf, Directory.GetFileSystemEntries(Path.GetDirectoryName(leaf)!).Single());
        Assert.AreEqual("local uncommitted changes", File.ReadAllText(leaf));
    }
}
