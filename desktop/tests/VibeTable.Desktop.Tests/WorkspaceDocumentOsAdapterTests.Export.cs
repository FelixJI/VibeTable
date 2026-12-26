using System.Text.Json;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

public sealed partial class WorkspaceDocumentOsAdapterTests
{
    [TestMethod]
    [DataRow("folder", "DOCUMENT_EXPORT_OCCUPIED")]
    [DataRow("file", "DOCUMENT_EXPORT_OCCUPIED")]
    [DataRow("duplicate", "DOCUMENT_EXPORT_DUPLICATE")]
    [DataRow("workspace", "DOCUMENT_EXPORT_CONFLICT")]
    [DataRow("locked", "DOCUMENT_EXPORT_INTERRUPTED")]
    [DataRow("retired", "DOCUMENT_HANDLE_INVALID")]
    [DataRow("expired", "DOCUMENT_HANDLE_EXPIRED")]
    [DataRow("cancel", null)]
    [DataRow("success", null)]
    public async Task FileExportReportsTheBatchOutcome(string scenario, string? code)
    {
        using var directory = new TemporaryDirectory();
        string root = Path.Combine(directory.Path, "workspace");
        string output = Directory.CreateDirectory(Path.Combine(directory.Path, "delivery")).FullName;
        string second = scenario == "duplicate" ? "B/notes.TXT" : "B/photo.txt";
        string[] names = ["A/Notes.txt", second];
        string[] paths = names.Select(name => WorkspaceDocumentOsAdapter.ResolveWorkspacePath(root, name)).ToArray();
        for (int i = 0; i < paths.Length; i++)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(paths[i])!);
            File.WriteAllText(paths[i], $"source {i}");
        }
        string target = Path.Combine(output, "photo.txt");
        if (scenario == "folder")
        {
            Directory.CreateDirectory(target);
            File.WriteAllText(Path.Combine(target, "keep"), "existing");
        }
        if (scenario == "file") File.WriteAllText(target, "existing");

        using var handler = new RecordingHandler(_ => throw new AssertFailedException("Export must not mutate file history."));
        using var gateway = Gateway(handler);
        var binding = new WorkspaceDocumentBinding(WorkspaceId, 7, false, root, gateway, []);
        var now = DateTimeOffset.UtcNow;
        var store = new DocumentCapabilityStore(() => now);
        string[] handles = names.Select(name =>
            store.Issue(WorkspaceId, 7, Guid.NewGuid(), name, RevisionId, ["dragOut"])).ToArray();
        var picker = new RecordingPicker
        {
            Selected = scenario switch { "workspace" => root, "cancel" => null, _ => output },
        };
        using var adapter = new WorkspaceDocumentOsAdapter(
            () => binding, store, new NoopActions(), new NoopPreview(), picker);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        if (scenario == "retired") controller.RotateCapabilityEpoch();
        if (scenario == "expired") now += DocumentCapabilityStore.DefaultTtl;
        using (FileStream? held = scenario == "locked"
            ? new FileStream(paths[1], FileMode.Open, FileAccess.ReadWrite, FileShare.None)
            : null)
        {
            await controller.DispatchAsync(Request("document.transferRequested", "export",
                JsonSerializer.Serialize(new { action = "export", handles, folder = "" })));
        }
        var reply = sink.Replies.Single();
        var result = JsonSerializer.SerializeToElement(reply.Payload);
        Assert.AreEqual(DocumentFilePickPurpose.ExportFolder, picker.Last.Purpose);
        Assert.AreEqual("source 0", File.ReadAllText(paths[0]));
        Assert.AreEqual("source 1", File.ReadAllText(paths[1]));
        if (scenario == "folder") Assert.AreEqual("existing", File.ReadAllText(Path.Combine(target, "keep")));
        if (scenario == "file") Assert.AreEqual("existing", File.ReadAllText(target));
        if (scenario is "locked" or "success")
            Assert.AreEqual("source 0", File.ReadAllText(Path.Combine(output, "Notes.txt")));
        else
            Assert.IsFalse(File.Exists(Path.Combine(output, "Notes.txt")));
        if (scenario == "success") Assert.AreEqual("source 1", File.ReadAllText(target));
        else if (scenario != "file") Assert.IsFalse(File.Exists(target));
        Assert.IsFalse(File.Exists(Path.Combine(root, "Notes.txt")));

        if (code is null)
        {
            Assert.AreEqual("document.actionCompleted", reply.Type);
            Assert.AreEqual(scenario == "success" ? 2 : 0, result.GetProperty("count").GetInt32());
        }
        else
        {
            Assert.AreEqual("operation.failed", reply.Type);
            Assert.AreEqual(code, result.GetProperty("code").GetString());
            Assert.IsFalse(result.GetProperty("message").GetString()!.Contains(directory.Path, StringComparison.OrdinalIgnoreCase));
        }
    }

    [TestMethod]
    [DataRow("shared", null)]
    [DataRow("cancel", null)]
    [DataRow("file", "DOCUMENT_EXPORT_OCCUPIED")]
    [DataRow("directory", "DOCUMENT_EXPORT_OCCUPIED")]
    [DataRow("parent", "DOCUMENT_EXPORT_OCCUPIED")]
    [DataRow("inside", "DOCUMENT_EXPORT_CONFLICT")]
    [DataRow("expired", "DOCUMENT_HANDLE_INVALID")]
    [DataRow("locked", "DOCUMENT_EXPORT_INTERRUPTED")]
    [DataRow("over-limit", "BAD_PAYLOAD")]
    public async Task FolderExportChecksAllTargetsBeforeCreatingAnything(string scenario, string? code)
    {
        using var directory = new TemporaryDirectory();
        string output = Directory.CreateDirectory(Path.Combine(directory.Path, "delivery")).FullName;
        string root = Path.Combine(directory.Path, "workspace");
        string[] names = ["A/item.txt", "item.txt", scenario == "inside" ? "workspace/item.txt" : "B/deeper/item.txt"];
        using var handler = new RecordingHandler(_ => throw new AssertFailedException("No metadata writes."));
        using var gateway = Gateway(handler);
        var binding = new WorkspaceDocumentBinding(WorkspaceId, 7, false, root, gateway, []);
        var store = new DocumentCapabilityStore();
        string[] handles = names.Select(name =>
            store.Issue(WorkspaceId, 7, Guid.NewGuid(), name, RevisionId, ["dragOut"])).ToArray();
        if (scenario == "over-limit") handles = Enumerable.Repeat(handles[0], 501).ToArray();
        string[] sources = names.Select(name => WorkspaceDocumentOsAdapter.ResolveWorkspacePath(root, name)).ToArray();
        for (int i = 0; i < sources.Length; ++i)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(sources[i])!);
            File.WriteAllText(sources[i], $"original {i}");
        }
        string destination = scenario == "inside" ? directory.Path : output;
        string[] targets = names.Select(name => Path.Combine(destination, name)).ToArray();
        string parent = Path.Combine(output, "B");
        if (scenario is "file" or "shared") Directory.CreateDirectory(Path.GetDirectoryName(targets[2])!);
        if (scenario == "file") File.WriteAllText(targets[2], "other");
        if (scenario == "directory") Directory.CreateDirectory(targets[2]);
        if (scenario == "parent") File.WriteAllText(parent, "other");
        if (scenario == "shared") File.WriteAllText(Path.Combine(parent, "keep"), "other");

        var picker = new RecordingPicker { Selected = scenario == "cancel" ? null : destination };
        using var adapter = new WorkspaceDocumentOsAdapter(
            () => binding, store, new NoopActions(), new NoopPreview(), picker);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        if (scenario == "expired") controller.RotateCapabilityEpoch();
        using (FileStream? held = scenario == "locked"
            ? new FileStream(sources[2], FileMode.Open, FileAccess.ReadWrite, FileShare.None)
            : null)
        {
            await controller.DispatchAsync(Request("document.transferRequested", "folder-export",
                JsonSerializer.Serialize(new { action = "exportFolders", handles, folder = root })));
        }

        var reply = sink.Replies.Single();
        var result = JsonSerializer.SerializeToElement(reply.Payload);
        if (code is null)
        {
            Assert.AreEqual("document.actionCompleted", reply.Type);
            Assert.AreEqual("exportFolders", result.GetProperty("action").GetString());
            Assert.AreEqual(scenario == "cancel" ? 0 : 3, result.GetProperty("count").GetInt32());
        }
        else
        {
            Assert.AreEqual("operation.failed", reply.Type);
            Assert.AreEqual(code, result.GetProperty("code").GetString());
            Assert.IsFalse(result.GetProperty("message").GetString()!.Contains(directory.Path, StringComparison.OrdinalIgnoreCase));
        }
        for (int i = 0; i < sources.Length; ++i)
        {
            Assert.AreEqual($"original {i}", File.ReadAllText(sources[i]));
            if (scenario == "shared" || (scenario == "locked" && i < 2))
                Assert.AreEqual($"original {i}", File.ReadAllText(targets[i]));
            else if (i == 2 && scenario == "file") Assert.AreEqual("other", File.ReadAllText(targets[i]));
            else if (i == 2 && scenario == "directory") Assert.IsTrue(Directory.Exists(targets[i]));
            else Assert.IsFalse(Path.Exists(targets[i]));
        }
        if (scenario is not ("shared" or "locked")) Assert.IsFalse(Directory.Exists(Path.Combine(destination, "A")));
        if (scenario == "parent") Assert.AreEqual("other", File.ReadAllText(parent));
        if (scenario == "shared") Assert.AreEqual("other", File.ReadAllText(Path.Combine(parent, "keep")));
        Assert.IsFalse(File.Exists(Path.Combine(root, "item.txt")));
    }
}
