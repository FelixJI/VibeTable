using System.IO;
using System.Text.Json.Nodes;
using VibeTable.Contracts;
using VibeTable.Infrastructure.Workspace;

namespace VibeTable.Infrastructure.Tests.Workspace;

[TestClass]
public sealed class ReplicaWorkspaceRecoveryTests
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "vibetable-replica-test-" + Guid.NewGuid().ToString("N"));

    [TestInitialize]
    public void Initialize() => Directory.CreateDirectory(_root);

    [TestCleanup]
    public void CleanUp() => Directory.Delete(_root, recursive: true);

    [TestMethod]
    public void MigratingAnImportedWorkspaceAndRehydratingItsCachePreservesLineage()
    {
        string activity = Path.Combine(_root, "activity");
        string replica = Path.Combine(_root, "replica");
        var direct = WorkspaceLayout.Create(activity, "已导入", WorkspaceStorageMode.Direct, WorkspaceEncryptionMode.Convenient);
        Guid id = direct.Manifest.WorkspaceId;
        Guid parent = Guid.NewGuid(), snapshot = Guid.NewGuid();
        var imported = WorkspaceLayout.SetImportProvenance(activity, parent, snapshot);
        string file = Path.Combine(WorkspaceLayout.Paths(activity).Files, "note.txt");
        File.WriteAllText(file, "local only");

        // These are the two layout operations used by the desktop storage broker.
        WorkspaceLayout.RewriteStorageMode(activity, id, WorkspaceStorageMode.Mirrored);
        WorkspaceLayout.CreateReplicaRoot(replica, activity, id);
        var recreated = WorkspaceLayout.CreateActivityRoot(replica, Path.Combine(_root, "next-device"));
        foreach (string path in new[] { activity, replica, recreated.ActivityRoot })
        {
            var manifest = WorkspaceLayout.ReadManifest(path);
            Assert.AreEqual(imported with { StorageMode = WorkspaceStorageMode.Mirrored }, manifest);
        }
        Assert.IsTrue(Directory.Exists(WorkspaceLayout.Paths(recreated.ActivityRoot).Data));
        Assert.IsFalse(Directory.Exists(WorkspaceLayout.Paths(replica).Data));
        Assert.AreEqual("local only", File.ReadAllText(file));
        Assert.IsFalse(File.Exists(Path.Combine(WorkspaceLayout.Paths(replica).Files, "note.txt")));
    }

    [TestMethod]
    public void AStaleWorkspaceIdentityCannotPublishAReplicaChangeOrDeleteTheActivityRoot()
    {
        string activity = Path.Combine(_root, "activity"), replica = Path.Combine(_root, "replica");
        var direct = WorkspaceLayout.Create(activity, "Actual", WorkspaceStorageMode.Direct, WorkspaceEncryptionMode.None);
        Guid staleId = Guid.NewGuid();
        foreach (Action action in new Action[]
        {
            () => WorkspaceLayout.RewriteStorageMode(activity, staleId, WorkspaceStorageMode.Mirrored),
            () => WorkspaceLayout.CreateReplicaRoot(replica, activity, staleId),
            () => WorkspaceLayout.DeleteWorkspaceRoot(activity, staleId),
        })
        {
            var error = Assert.ThrowsExactly<WorkspaceRegistryException>(action);
            Assert.AreEqual("workspace.identity_mismatch", error.Code);
        }
        var noCache = Assert.ThrowsExactly<WorkspaceRegistryException>(() =>
            WorkspaceLayout.CreateActivityRoot(activity, replica));
        Assert.AreEqual("workspace.activity_root_not_required", noCache.Code);
        Assert.AreEqual(direct.Manifest, WorkspaceLayout.ReadManifest(activity));
        Assert.IsFalse(Directory.Exists(replica));
    }

    [TestMethod]
    public void FailedSecondRootCreationCleansOnlyTheNewlyPublishedReplica()
    {
        string replica = Path.Combine(_root, "replica"), occupied = Path.Combine(_root, "occupied");
        File.WriteAllText(occupied, "existing file");
        Assert.ThrowsExactly<IOException>(() =>
            WorkspaceLayout.Create(replica, "Two roots", WorkspaceStorageMode.Mirrored, WorkspaceEncryptionMode.None, occupied));
        Assert.IsFalse(Directory.Exists(replica));
        Assert.AreEqual("existing file", File.ReadAllText(occupied));
    }

    [TestMethod]
    public void CorruptManifestCannotBeUsedToBindImportOrRecreateActivityData()
    {
        string activity = Path.Combine(_root, "activity"), replica = Path.Combine(_root, "replica");
        WorkspaceLayout.Create(replica, "Two roots", WorkspaceStorageMode.Mirrored, WorkspaceEncryptionMode.None, activity);
        string path = Path.Combine(WorkspaceLayout.Paths(replica).Metadata, WorkspaceLayout.ManifestFileName);
        JsonNode manifest = JsonNode.Parse(File.ReadAllText(path))!;
        manifest["workspaceId"] = "not-a-uuid";
        File.WriteAllText(path, manifest.ToJsonString());

        var error = Assert.ThrowsExactly<WorkspaceRegistryException>(() =>
            WorkspaceLayout.CreateActivityRoot(replica, Path.Combine(_root, "replacement")));
        Assert.AreEqual("workspace.manifest_corrupt", error.Code);
        Assert.IsFalse(Directory.Exists(Path.Combine(_root, "replacement")));
        error = Assert.ThrowsExactly<WorkspaceRegistryException>(() =>
            WorkspaceLayout.SetImportProvenance(activity, Guid.Empty, Guid.NewGuid()));
        Assert.AreEqual("workspace.import_provenance_invalid", error.Code);
        Assert.IsNull(WorkspaceLayout.ReadManifest(activity).ImportedFromWorkspaceId);
    }
}
