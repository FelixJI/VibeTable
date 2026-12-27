using System.Text.Json;
using VibeTable.Contracts;
using VibeTable.Desktop.Services;
using VibeTable.Infrastructure.Workspace;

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

    [TestMethod]
    [DataRow("replica", "exportFolders")]
    [DataRow("replica", "export")]
    [DataRow("common parent", "exportFolders")]
    [DataRow("volume parent", "exportFolders")]
    [DataRow("volume activity", "export")]
    [DataRow("volume child", "exportFolders")]
    [DataRow("absent folder", "exportFolders")]
    [DataRow("absent flat", "export")]
    [DataRow("absent ancestor", "export")]
    [DataRow("short alias", "exportFolders")]
    [DataRow("literal", "exportFolders")]
    [DataRow("missing replica", "exportFolders")]
    [DataRow("volume replica", "exportFolders")]
    [DataRow("outside", "exportFolders")]
    public async Task ExportKeepsBothMirroredRootsIntact(string location, string action)
    {
        using var directory = new TemporaryDirectory();
        var layout = WorkspaceLayout.Create(Path.Combine(directory.Path, "replica"), "Test mirror",
            WorkspaceStorageMode.Mirrored, WorkspaceEncryptionMode.Convenient,
            Path.Combine(directory.Path, "activity"), WorkspaceId);
        string root = layout.ActivityRoot;
        string outside = Directory.CreateDirectory(Path.Combine(directory.Path, "activity-delivery")).FullName;
        // An unrelated handover directory may have a similarly named backup.
        // It is private and not needed to determine the destination.
        string other = Directory.CreateDirectory(Path.Combine(outside, ".vibetable")).FullName;
        string privateFile = Path.Combine(other, "workspace.json");
        File.WriteAllText(privateFile, "unrelated");
        using var locked = new FileStream(privateFile, FileMode.Open, FileAccess.Read, FileShare.None);
        if (location == "literal") Directory.CreateDirectory(Path.Combine(outside, "REPORT~1"));
        string? shortName = null;
        if (location == "short alias")
        {
            string existing = Directory.CreateDirectory(Path.Combine(outside, "Reports Archive")).FullName;
            File.WriteAllText(Path.Combine(existing, "previous.txt"), "another delivery");
            var shortPath = new System.Text.StringBuilder(1024);
            uint length = GetShortPathNameW(existing, shortPath, (uint)shortPath.Capacity);
            Assert.IsTrue(length > 0 && length < shortPath.Capacity);
            Assert.IsTrue(Directory.Exists(shortPath.ToString()));
            shortName = Path.GetFileName(shortPath.ToString());
            Console.WriteLine($"Reports Archive -> {shortName}");
        }
        // A volume without short names must accept a literal name containing '~'.
        bool alias = shortName is not null && shortName != "Reports Archive";
        string second = location switch
        {
            "volume parent" => "activity/last.txt",
            "absent folder" => "offline/last.txt",
            "absent flat" or "absent ancestor" => "B/offline",
            "literal" => "REPORT~1/last.txt",
            "short alias" => (alias ? shortName : "REPORT~1") + "/last.txt",
            _ => "replica/last.txt",
        };
        string[] names = ["A/first.txt", second];
        string[] sources = names.Select(name => WorkspaceDocumentOsAdapter.ResolveWorkspacePath(root, name)).ToArray();
        for (int i = 0; i < sources.Length; ++i)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(sources[i])!);
            File.WriteAllText(sources[i], $"original {i}");
        }

        using var handler = new RecordingHandler(_ => throw new AssertFailedException("No metadata writes."));
        using var gateway = Gateway(handler);
        var binding = new WorkspaceDocumentBinding(WorkspaceId, 7, false, root, gateway, [])
        {
            ReplicaRoot = location switch
            {
                "absent ancestor" => Path.Combine(directory.Path, "offline", "copy"),
                "missing replica" or "absent folder" or "absent flat" => Path.Combine(directory.Path, "offline"),
                _ => layout.SelectedRoot,
            },
        };
        var store = new DocumentCapabilityStore();
        string[] handles = names.Select(name =>
            store.Issue(WorkspaceId, 7, Guid.NewGuid(), name, RevisionId, ["dragOut"])).ToArray();
        var picker = new RecordingPicker
        {
            Selected = location switch
            {
                "outside" or "missing replica" or "short alias" or "literal" => outside,
                "volume child" => VolumePath(Path.Combine(root, "files")),
                "common parent" => directory.Path,
                "volume parent" or "absent folder" or "absent flat" or "absent ancestor" => VolumePath(directory.Path),
                "volume activity" => VolumePath(root),
                "volume replica" => VolumePath(layout.SelectedRoot),
                _ => layout.SelectedRoot,
            },
        };
        using var adapter = new WorkspaceDocumentOsAdapter(
            () => binding, store, new NoopActions(), new NoopPreview(), picker);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        string[] before = Directory.GetFileSystemEntries(directory.Path, "*", SearchOption.AllDirectories);
        await controller.DispatchAsync(Request("document.transferRequested", "mirror-export",
            JsonSerializer.Serialize(new { action, handles })));

        var reply = sink.Replies.Single();
        var result = JsonSerializer.SerializeToElement(reply.Payload);
        if (location is "outside" or "missing replica" or "literal" || (location == "short alias" && !alias))
        {
            Assert.AreEqual("document.actionCompleted", reply.Type);
            for (int i = 0; i < names.Length; ++i)
                Assert.AreEqual($"original {i}", File.ReadAllText(Path.Combine(outside, names[i])));
        }
        else
        {
            string[] after = Directory.GetFileSystemEntries(directory.Path, "*", SearchOption.AllDirectories);
            CollectionAssert.AreEquivalent(before, after,
                string.Join(", ", after.Except(before).Select(path => Path.GetRelativePath(directory.Path, path))));
            Assert.AreEqual("operation.failed", reply.Type);
            Assert.AreEqual("DOCUMENT_EXPORT_CONFLICT", result.GetProperty("code").GetString());
        }
        for (int i = 0; i < sources.Length; ++i)
            Assert.AreEqual($"original {i}", File.ReadAllText(sources[i]));
        if (location == "short alias")
            Assert.AreEqual("another delivery", File.ReadAllText(Path.Combine(outside, "Reports Archive", "previous.txt")));
        Assert.AreEqual(WorkspaceId, WorkspaceLayout.ReadManifest(root).WorkspaceId);
        Assert.AreEqual(WorkspaceId, WorkspaceLayout.ReadManifest(layout.SelectedRoot).WorkspaceId);
    }

    [TestMethod]
    [DataRow("REPORT~1", "Reports Archive/last.txt", "exportFolders", false)]
    [DataRow("REPORT~1/copy", "Reports Archive/last.txt", "exportFolders", false)]
    [DataRow("sub/REPORT~1", "sub/Reports Archive/last.txt", "exportFolders", false)]
    [DataRow("REPORT~1.TXT", "Reports Archive.txt", "export", false)]
    [DataRow("REPORT~1", "B/last.txt", "exportFolders", true)]
    [DataRow("REPORT~1", "Existing delivery/last.txt", "exportFolders", true)]
    [DataRow("other/REPORT~1", "Reports Archive/last.txt", "exportFolders", true)]
    public async Task MissingReplicaKeepsItsShortName(string replica, string second, string action, bool allowed)
    {
        using var directory = new TemporaryDirectory();
        var layout = WorkspaceLayout.Create(Path.Combine(directory.Path, "mirror"), "Test mirror",
            WorkspaceStorageMode.Mirrored, WorkspaceEncryptionMode.Convenient,
            Path.Combine(directory.Path, "activity"), WorkspaceId);
        string root = layout.ActivityRoot;
        string dest = Directory.CreateDirectory(Path.Combine(directory.Path, "handover")).FullName;
        Directory.CreateDirectory(Path.Combine(dest, "Existing delivery"));
        string missing = Path.Combine(dest, replica);
        string[] names = ["A/first.txt", second];
        string[] sources = names.Select(name => WorkspaceDocumentOsAdapter.ResolveWorkspacePath(root, name)).ToArray();
        for (int i = 0; i < names.Length; ++i)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(sources[i])!);
            File.WriteAllText(sources[i], $"original {i}");
        }

        using var handler = new RecordingHandler(_ => throw new AssertFailedException("No metadata writes."));
        using var gateway = Gateway(handler);
        var binding = new WorkspaceDocumentBinding(WorkspaceId, 7, false, root, gateway, []) { ReplicaRoot = missing };
        var store = new DocumentCapabilityStore();
        string[] handles = names.Select(name =>
            store.Issue(WorkspaceId, 7, Guid.NewGuid(), name, RevisionId, ["dragOut"])).ToArray();
        var picker = new RecordingPicker { Selected = VolumePath(dest) };
        using var adapter = new WorkspaceDocumentOsAdapter(
            () => binding, store, new NoopActions(), new NoopPreview(), picker);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        var before = Directory.GetFileSystemEntries(dest, "*", SearchOption.AllDirectories);
        await controller.DispatchAsync(Request("document.transferRequested", "short-replica",
            JsonSerializer.Serialize(new { action, handles })));

        var reply = sink.Replies.Single();
        Assert.IsFalse(Directory.Exists(missing) || File.Exists(missing), $"Occupied {replica} during {action}");
        if (allowed)
        {
            Assert.AreEqual("document.actionCompleted", reply.Type);
            for (int i = 0; i < names.Length; ++i)
                Assert.AreEqual($"original {i}", File.ReadAllText(Path.Combine(dest, names[i])));
        }
        else
        {
            CollectionAssert.AreEquivalent(before, Directory.GetFileSystemEntries(dest, "*", SearchOption.AllDirectories));
            Assert.AreEqual("operation.failed", reply.Type);
            Assert.AreEqual("DOCUMENT_EXPORT_CONFLICT", JsonSerializer.SerializeToElement(reply.Payload).GetProperty("code").GetString());
        }
        for (int i = 0; i < names.Length; ++i)
            Assert.AreEqual($"original {i}", File.ReadAllText(sources[i]));
    }

    [TestMethod]
    [DataRow("REPORT~1/last.txt", "Reports Archive/first.txt", "exportFolders")]
    [DataRow("REPORT~1.TXT", "Reports Archive.txt", "exportFolders")]
    [DataRow("REPORT~1", "Reports Archive/notes.txt", "exportFolders")]
    [DataRow("sub/REPORT~1/last.txt", "sub/Reports Archive/PROJEC~1.TXT", "exportFolders")]
    [DataRow("A/REPORT~1.TXT", "B/Reports Archive.txt", "export")]
    public async Task LiteralShortNamesSurviveBothSelectionOrders(string literal, string longer, string action)
    {
        using var directory = new TemporaryDirectory();
        string root = Path.Combine(directory.Path, "workspace");
        using var handler = new RecordingHandler(_ => throw new AssertFailedException("No metadata writes."));
        using var gateway = Gateway(handler);
        var binding = new WorkspaceDocumentBinding(WorkspaceId, 7, false, root, gateway, []);
        var store = new DocumentCapabilityStore();
        // This order lets both names coexist even when the volume generates aliases.
        string[] names = [literal, longer];
        string[] sources = names.Select(name => WorkspaceDocumentOsAdapter.ResolveWorkspacePath(root, name)).ToArray();
        for (int i = 0; i < sources.Length; ++i)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(sources[i])!);
            File.WriteAllText(sources[i], $"original {i}");
        }

        foreach (bool longFirst in new[] { false, true })
        {
            string destination = Directory.CreateDirectory(
                Path.Combine(directory.Path, longFirst ? "long-first" : "short-first")).FullName;
            var picker = new RecordingPicker { Selected = destination };
            using var adapter = new WorkspaceDocumentOsAdapter(
                () => binding, store, new NoopActions(), new NoopPreview(), picker);
            var sink = new FakeWebReplySink();
            var controller = new DocumentBrowseRequestController(sink);
            controller.SetWorkspace(adapter);
            string[] handles = names.Select(name =>
                store.Issue(WorkspaceId, 7, Guid.NewGuid(), name, RevisionId, ["dragOut"])).ToArray();
            if (longFirst) Array.Reverse(handles);
            await controller.DispatchAsync(Request("document.transferRequested", "export-literal",
                JsonSerializer.Serialize(new { action, handles })));

            string[] expected = names.Select(name => action == "export" ? Path.GetFileName(name) : name).ToArray();
            string[] actual = Directory.GetFiles(destination, "*", SearchOption.AllDirectories)
                .Select(file => Path.GetRelativePath(destination, file).Replace('\\', '/')).ToArray();
            var reply = sink.Replies.Single();
            Assert.AreEqual("document.actionCompleted", reply.Type,
                $"longFirst={longFirst}, delivered: {string.Join(", ", actual)}, {JsonSerializer.Serialize(reply.Payload)}");
            CollectionAssert.AreEquivalent(expected, actual);
            for (int i = 0; i < names.Length; ++i)
            {
                Assert.AreEqual($"original {i}", File.ReadAllText(Path.Combine(destination, expected[i])));
                Assert.AreEqual($"original {i}", File.ReadAllText(sources[i]));
            }
        }
    }

    // Exercise another Windows name for the same directory without creating a drive mapping.
    private static string VolumePath(string path)
    {
        string drive = Path.GetPathRoot(path)!;
        var volume = new System.Text.StringBuilder(64);
        Assert.IsTrue(GetVolumeNameForVolumeMountPointW(drive, volume, (uint)volume.Capacity));
        string alternate = Path.Combine(volume.ToString(), Path.GetRelativePath(drive, path));
        Assert.IsTrue(Directory.Exists(alternate));
        Assert.AreNotEqual(Path.GetPathRoot(path), Path.GetPathRoot(alternate));
        return alternate;
    }

    [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode, ExactSpelling = true)]
    private static extern uint GetShortPathNameW(
        string path, System.Text.StringBuilder shortPath, uint length);

    [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode, ExactSpelling = true)]
    private static extern bool GetVolumeNameForVolumeMountPointW(
        string root, System.Text.StringBuilder volume, uint length);
}
