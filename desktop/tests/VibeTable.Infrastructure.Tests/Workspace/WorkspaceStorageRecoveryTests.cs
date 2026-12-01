using VibeTable.Contracts;
using VibeTable.Infrastructure.Workspace;

namespace VibeTable.Infrastructure.Tests.Workspace;

[TestClass]
public sealed class WorkspaceStorageRecoveryTests
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), $"storage-recovery-{Guid.NewGuid():N}");
    private readonly WorkspaceStorageManager _storage = new();
    private string Source => Path.Combine(_root, "source");
    private string Target => Path.Combine(_root, "target");
    private static readonly ReleaseActivityCacheContext Verified = new(true, true, false, true);

    [TestInitialize]
    public void CreateWorkspace()
    {
        WorkspaceLayout.Create(Source, "Local activity", WorkspaceStorageMode.Direct,
            WorkspaceEncryptionMode.Convenient);
        File.WriteAllText(Path.Combine(Source, "files", "note.txt"), "original");
    }

    [TestCleanup]
    public void CleanUp() => Directory.Delete(_root, recursive: true);

    [TestMethod]
    public void PublishedMoveCanResumeUnlessThePublishedCopyHasChanged()
    {
        Directory.CreateDirectory(Target);
        var move = _storage.PreviewMove(Source, Target);
        _storage.ApplyMove(move);
        _storage.ApplyMove(move);
        Assert.AreEqual(move.WorkspaceId, WorkspaceLayout.ReadManifest(Target).WorkspaceId);

        string published = Path.Combine(Target, "files", "note.txt");
        File.WriteAllText(published, "modified");
        var error = Assert.ThrowsExactly<WorkspaceRegistryException>(() => _storage.ApplyMove(move));
        Assert.AreEqual("workspace.storage_target_not_empty", error.Code);
        Assert.AreEqual("modified", File.ReadAllText(published));
        Assert.AreEqual("original", File.ReadAllText(Path.Combine(Source, "files", "note.txt")));
    }

    [TestMethod]
    public void CacheReleaseRechecksSyncStateAndContentsBeforeRemovingActivityCopy()
    {
        var plan = _storage.PreviewReleaseActivityCache(Source, Verified);
        var error = Assert.ThrowsExactly<WorkspaceRegistryException>(() =>
            _storage.ApplyReleaseActivityCache(plan, Verified with { HasPendingSync = true }));
        Assert.AreEqual("workspace.release_cache_unsafe", error.Code);

        string note = Path.Combine(Source, "files", "note.txt");
        File.WriteAllText(note, "new data");
        error = Assert.ThrowsExactly<WorkspaceRegistryException>(() =>
            _storage.ApplyReleaseActivityCache(plan, Verified));
        Assert.AreEqual("workspace.release_cache_unsafe", error.Code);
        Assert.AreEqual("new data", File.ReadAllText(note));

        var fresh = _storage.PreviewReleaseActivityCache(Source, Verified);
        _storage.ApplyReleaseActivityCache(fresh, Verified);
        Assert.IsFalse(Directory.Exists(Source));
    }
}
