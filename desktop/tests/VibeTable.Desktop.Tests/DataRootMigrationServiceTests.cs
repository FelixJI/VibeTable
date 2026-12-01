using System.Security.AccessControl;
using System.Security.Principal;
using System.Text.Json;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class DataRootMigrationServiceTests
{
    private string _root = null!;

    [TestInitialize]
    public void Initialize()
    {
        _root = Path.Combine(
            Path.GetTempPath(),
            "vibetable-migration-" + Guid.NewGuid().ToString("N"));
    }

    [TestCleanup]
    public void Cleanup()
    {
        if (!Directory.Exists(_root))
        {
            return;
        }
        foreach (string file in Directory.EnumerateFiles(
                     _root,
                     "*",
                     SearchOption.AllDirectories))
        {
            File.SetAttributes(file, FileAttributes.Normal);
        }
        Directory.Delete(_root, recursive: true);
    }

    [TestMethod]
    [DataRow("document.txt")]
    [DataRow("activity/tenant/document.txt")]
    public void SharingViolationAfterCopyRetainsSourceUntilRetry(string relativePath)
    {
        (string source, string target) = CreateRoots("source", "target");
        string original = Path.Combine(source, relativePath);
        string copy = Path.Combine(target, relativePath);
        Directory.CreateDirectory(Path.GetDirectoryName(original)!);
        File.WriteAllText(original, "未关闭的工作区文档");
        DataRootMigrationService.Arm(source, target, true);

        using (File.Open(original, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            var failure = Assert.ThrowsExactly<DataRootMigrationService.DataRootMigrationException>(
                () => DataRootMigrationService.ApplyIfNeeded(target, source));
            Assert.AreEqual("data.migration_entry_failed", failure.ErrorCode);
            Assert.AreEqual(File.ReadAllText(original), File.ReadAllText(copy));
            Assert.IsTrue(File.Exists(Path.Combine(source, "mode-switch-pending.json")));
        }

        Assert.AreEqual(DataRootMigrationService.MigrationOutcome.Migrated,
            DataRootMigrationService.ApplyIfNeeded(target, source));
        Assert.IsFalse(Directory.Exists(source));
        Assert.AreEqual("未关闭的工作区文档", File.ReadAllText(copy));
    }

    [TestMethod]
    public void ArmThenApplyMovesEntriesAndRemovesTheOutgoingRoot()
    {
        (string source, string target) = CreateRoots("source", "target");
        Directory.CreateDirectory(Path.Combine(source, "shell"));
        File.WriteAllText(
            Path.Combine(source, "shell", "app-preferences.json"),
            "{}");
        Directory.CreateDirectory(Path.Combine(source, "activity", "ws-1"));
        File.WriteAllText(
            Path.Combine(source, "activity", "ws-1", "workspace.db"),
            "db");
        // A leftover session-lock file from the previous instance is
        // migration bookkeeping, never user data.
        File.WriteAllText(Path.Combine(source, ".session.lock"), string.Empty);

        DataRootMigrationService.Arm(source, target, true);
        Assert.IsTrue(File.Exists(Path.Combine(
            source,
            "mode-switch-pending.json")));

        var outcome = DataRootMigrationService.ApplyIfNeeded(target, source);

        Assert.AreEqual(
            DataRootMigrationService.MigrationOutcome.Migrated,
            outcome);
        Assert.IsTrue(File.Exists(Path.Combine(
            target,
            "shell",
            "app-preferences.json")));
        Assert.IsTrue(File.Exists(Path.Combine(
            target,
            "activity",
            "ws-1",
            "workspace.db")));
        Assert.IsFalse(Directory.Exists(source), "A completed migration drains the source root.");
    }

    [TestMethod]
    public void InterruptedMigrationRetriesAndSkipsSettledEntries()
    {
        (string source, string target) = CreateRoots("source", "target");
        File.WriteAllText(Path.Combine(source, "a.txt"), "a");
        File.WriteAllText(Path.Combine(source, "b.txt"), "b");
        DataRootMigrationService.Arm(source, target, true);

        // First attempt moves only the first entry, emulating a crash.
        Directory.CreateDirectory(target);
        File.Move(Path.Combine(source, "a.txt"), Path.Combine(target, "a.txt"));
        Assert.IsTrue(File.Exists(Path.Combine(source, "mode-switch-pending.json")));

        var outcome = DataRootMigrationService.ApplyIfNeeded(target, source);

        Assert.AreEqual(
            DataRootMigrationService.MigrationOutcome.Migrated,
            outcome);
        Assert.IsTrue(File.Exists(Path.Combine(target, "a.txt")));
        Assert.IsTrue(File.Exists(Path.Combine(target, "b.txt")));
        Assert.IsFalse(Directory.Exists(source));
    }

    [TestMethod]
    public void ConflictingTargetEntryKeepsTheSourceIntact()
    {
        (string source, string target) = CreateRoots("source", "target");
        File.WriteAllText(Path.Combine(source, "a.txt"), "source copy");
        Directory.CreateDirectory(target);
        File.WriteAllText(Path.Combine(target, "a.txt"), "pre-existing target data");
        DataRootMigrationService.Arm(source, target, true);

        DataRootMigrationService.DataRootMigrationException failure =
            Assert.ThrowsExactly<DataRootMigrationService.DataRootMigrationException>(
                () => DataRootMigrationService.ApplyIfNeeded(target, source));

        Assert.AreEqual("data.migration_residual_entries", failure.ErrorCode);
        Assert.IsTrue(File.Exists(Path.Combine(source, "a.txt")),
            "A conflict keeps the source entry for manual resolution.");
        Assert.IsTrue(File.Exists(Path.Combine(source, "mode-switch-pending.json")),
            "The pending marker survives for the next retry.");
    }

    [TestMethod]
    public void StalePendingMarkerIsDiscardedWhenModeFlippedBack()
    {
        (string source, string target) = CreateRoots("source", "target");
        File.WriteAllText(Path.Combine(source, "a.txt"), "a");
        // The user flipped the switch twice before restarting: the pending
        // marker in the outgoing root targets a root that is no longer active.
        DataRootMigrationService.Arm(source, target, true);

        // The active root is `source` again (marker removed); applying against
        // itself must discard the stale pending file without moving anything.
        var outcome = DataRootMigrationService.ApplyIfNeeded(source, target);

        Assert.AreEqual(DataRootMigrationService.MigrationOutcome.None, outcome);
        Assert.IsTrue(File.Exists(Path.Combine(source, "a.txt")));
        Assert.IsFalse(File.Exists(Path.Combine(source, "mode-switch-pending.json")));
    }

    [TestMethod]
    public void LaunchApplicationSkipsRedirectedModes()
    {
        var testMode = new HostStartupOptions
        {
            TestMode = true,
            ReadinessDir = Path.Combine(_root, "readiness"),
        };
        var devMode = new HostStartupOptions
        {
            DevelopmentDataRoot = Path.Combine(_root, "dev"),
        };

        Assert.AreEqual(
            DataRootMigrationService.MigrationOutcome.None,
            DataRootMigrationService.ApplyForLaunch(
                testMode,
                AppContext.BaseDirectory,
                _root));
        Assert.AreEqual(
            DataRootMigrationService.MigrationOutcome.None,
            DataRootMigrationService.ApplyForLaunch(
                devMode,
                AppContext.BaseDirectory,
                _root));
    }

    [TestMethod]
    public void MigrationRelocatesRegisteredWorkspacePathsAndKeepsExternalOnes()
    {
        (string source, string target) = CreateRoots("source", "target");
        string workspaceId = "11111111-1111-4111-8111-111111111111";
        string managedRoot = Path.Combine(
            source, "shell", "workspaces", workspaceId);
        Directory.CreateDirectory(Path.Combine(managedRoot, ".vibetable"));
        File.WriteAllText(
            Path.Combine(managedRoot, ".vibetable", "workspace.json"),
            $$"""{"workspaceId":"{{workspaceId}}"}""");
        Directory.CreateDirectory(Path.Combine(source, "shell"));
        File.WriteAllText(
            Path.Combine(source, "shell", "workspace-registry-v2.json"),
            $$"""
            {"formatVersion":2,"workspaces":[
              {"workspaceId":"{{workspaceId}}",
               "selectedRoot":"{{managedRoot.Replace("\\", "\\\\")}}",
               "activityRoot":null},
              {"workspaceId":"22222222-2222-4222-8222-222222222222",
               "selectedRoot":"D:\\External\\ws","activityRoot":null}]}
            """);
        DataRootMigrationService.Arm(source, target, true);

        var outcome = DataRootMigrationService.ApplyIfNeeded(target, source);

        Assert.AreEqual(
            DataRootMigrationService.MigrationOutcome.Migrated,
            outcome);
        string registry = File.ReadAllText(Path.Combine(
            target, "shell", "workspace-registry-v2.json"));
        StringAssert.Contains(
            registry,
            Path.Combine(target, "shell", "workspaces", workspaceId)
                .Replace("\\", "\\\\"),
            "The managed workspace root must follow the data.");
        StringAssert.Contains(registry, "D:\\\\External\\\\ws",
            "Externally rooted workspaces keep their registration.");
    }

    [TestMethod]
    public void MigrationFailsWhenARelocatedWorkspaceIdentityMismatches()
    {
        (string source, string target) = CreateRoots("source", "target");
        string workspaceId = "11111111-1111-4111-8111-111111111111";
        string managedRoot = Path.Combine(
            source, "shell", "workspaces", workspaceId);
        Directory.CreateDirectory(Path.Combine(managedRoot, ".vibetable"));
        File.WriteAllText(
            Path.Combine(managedRoot, ".vibetable", "workspace.json"),
            """{"workspaceId":"33333333-3333-4333-8333-333333333333"}""");
        Directory.CreateDirectory(Path.Combine(source, "shell"));
        File.WriteAllText(
            Path.Combine(source, "shell", "workspace-registry-v2.json"),
            $$"""{"formatVersion":2,"workspaces":[{"workspaceId":"{{workspaceId}}","selectedRoot":"{{managedRoot.Replace("\\", "\\\\")}}","activityRoot":null}]}""");
        DataRootMigrationService.Arm(source, target, true);

        DataRootMigrationService.DataRootMigrationException failure =
            Assert.ThrowsExactly<DataRootMigrationService.DataRootMigrationException>(
                () => DataRootMigrationService.ApplyIfNeeded(target, source));

        Assert.AreEqual(
            "data.migration_workspace_identity_mismatch",
            failure.ErrorCode);
        Assert.IsTrue(File.Exists(Path.Combine(
                source,
                "shell",
                "workspace-registry-v2.json")),
            "A failed relocation keeps the source untouched for retry.");
    }

    [TestMethod]
    public void RetryFinishesLedgerBackedCleanupOfAnAlreadyCopiedEntry()
    {
        (string source, string target) = CreateRoots("source", "target");
        Directory.CreateDirectory(Path.Combine(source, "activity", "ws"));
        File.WriteAllText(
            Path.Combine(source, "activity", "ws", "workspace.db"),
            "db payload");
        DataRootMigrationService.Arm(source, target, true);
        // Emulate a cross-volume copy that committed the target tree and its
        // ledger entry, but died before deleting the source directory.
        Directory.CreateDirectory(Path.Combine(target, "activity", "ws"));
        File.WriteAllText(
            Path.Combine(target, "activity", "ws", "workspace.db"),
            "db payload");
        WriteLedger(source, target, "activity");

        var outcome = DataRootMigrationService.ApplyIfNeeded(target, source);

        Assert.AreEqual(
            DataRootMigrationService.MigrationOutcome.Migrated,
            outcome);
        Assert.IsFalse(Directory.Exists(source),
            "A ledger-owned copy lets the retry clean the source.");
        Assert.IsFalse(File.Exists(Path.Combine(
                target,
                "data-migration-ledger.json")),
            "A finished switch drops its ledger.");
    }

    [TestMethod]
    public void UnownedTargetDuplicatesAreKeptAsConflictsNotDeleted()
    {
        (string source, string target) = CreateRoots("source", "target");
        File.WriteAllText(Path.Combine(source, "app-preferences.json"), "new");
        // The target holds a pre-existing same-sized copy with NO ledger
        // entry: equal file size alone never proves this migration created
        // it, so the source must be preserved and the conflict reported.
        Directory.CreateDirectory(target);
        File.WriteAllText(Path.Combine(target, "app-preferences.json"), "old");
        DataRootMigrationService.Arm(source, target, true);

        DataRootMigrationService.DataRootMigrationException failure =
            Assert.ThrowsExactly<DataRootMigrationService.DataRootMigrationException>(
                () => DataRootMigrationService.ApplyIfNeeded(target, source));

        Assert.AreEqual("data.migration_residual_entries", failure.ErrorCode);
        Assert.AreEqual(
            "new",
            File.ReadAllText(Path.Combine(source, "app-preferences.json")),
            "An unowned target never licenses deleting the source.");
        Assert.AreEqual(
            "old",
            File.ReadAllText(Path.Combine(target, "app-preferences.json")));
    }

    [TestMethod]
    public void RetryWithPartiallyDeletedSourceVerifiesTheTargetIdentity()
    {
        (string source, string target) = CreateRoots("source", "target");
        string workspaceId = "11111111-1111-4111-8111-111111111111";
        string managedRoot = Path.Combine(
            source, "shell", "workspaces", workspaceId);
        Directory.CreateDirectory(Path.Combine(managedRoot, ".vibetable"));
        File.WriteAllText(
            Path.Combine(managedRoot, ".vibetable", "workspace.json"),
            ManifestJson(workspaceId));
        Directory.CreateDirectory(Path.Combine(source, "shell"));
        File.WriteAllText(
            Path.Combine(source, "shell", "workspace-registry-v2.json"),
            RegistryJson(managedRoot, workspaceId));
        DataRootMigrationService.Arm(source, target, true);
        // Emulate a committed cross-volume copy whose source-side cleanup was
        // interrupted midway: the source manifest is already gone, but the
        // committed target tree (with its ledger entry) is intact.
        string targetWorkspaceRoot = Path.Combine(
            target, "shell", "workspaces", workspaceId);
        Directory.CreateDirectory(
            Path.Combine(targetWorkspaceRoot, ".vibetable"));
        File.WriteAllText(
            Path.Combine(targetWorkspaceRoot, ".vibetable", "workspace.json"),
            ManifestJson(workspaceId));
        Directory.CreateDirectory(Path.Combine(target, "shell"));
        File.WriteAllText(
            Path.Combine(target, "shell", "workspace-registry-v2.json"),
            RegistryJson(targetWorkspaceRoot, workspaceId));
        WriteLedger(source, target, "shell");
        File.Delete(Path.Combine(managedRoot, ".vibetable", "workspace.json"));

        var outcome = DataRootMigrationService.ApplyIfNeeded(target, source);

        Assert.AreEqual(
            DataRootMigrationService.MigrationOutcome.Migrated,
            outcome,
            "A ledger-backed committed copy verifies identity on the target "
                + "and finishes the partially deleted source cleanup.");
        Assert.IsFalse(Directory.Exists(source));
    }

    [TestMethod]
    public void MigrationWrapsDeniedTargetWritesAsStructuredErrors()
    {
        (string source, string target) = CreateRoots("source", "target");
        File.WriteAllText(Path.Combine(source, "entry.txt"), "payload");
        DataRootMigrationService.Arm(source, target, true);
        Directory.CreateDirectory(target);
        var targetInfo = new DirectoryInfo(target);
        var security = new DirectorySecurity();
        FileSystemAccessRule deny = new(
            WindowsIdentity.GetCurrent().User!,
            FileSystemRights.Write
                | FileSystemRights.CreateFiles
                | FileSystemRights.CreateDirectories,
            AccessControlType.Deny);
        security.AddAccessRule(deny);
        targetInfo.SetAccessControl(security);
        try
        {
            DataRootMigrationService.DataRootMigrationException failure =
                Assert.ThrowsExactly<
                    DataRootMigrationService.DataRootMigrationException>(
                    () => DataRootMigrationService.ApplyIfNeeded(target, source));
            Assert.AreEqual("data.migration_unexpected_io", failure.ErrorCode);
            Assert.IsTrue(File.Exists(Path.Combine(source, "entry.txt")),
                "The denied write leaves the source untouched.");
        }
        finally
        {
            var restore = targetInfo.GetAccessControl();
            restore.RemoveAccessRuleSpecific(deny);
            targetInfo.SetAccessControl(restore);
        }
    }

    private static string ManifestJson(string workspaceId) =>
        "{\"workspaceId\":\"" + workspaceId + "\"}";

    private static string RegistryWithExternalEntry(
        string root,
        string workspaceId) =>
        "{\"formatVersion\":2,\"workspaces\":[{"
            + "\"workspaceId\":\"" + workspaceId
            + "\",\"selectedRoot\":\"" + root.Replace("\\", "\\\\")
            + "\",\"activityRoot\":null},{"
            + "\"workspaceId\":\"22222222-2222-4222-8222-222222222222\","
            + "\"selectedRoot\":\"D:\\\\External\\\\ws\",\"activityRoot\":null}]}";

    private static string RegistryJson(string root, string workspaceId) =>
        "{\"formatVersion\":2,\"workspaces\":[{\"workspaceId\":\"" + workspaceId
            + "\",\"selectedRoot\":\"" + root.Replace("\\", "\\\\")
            + "\",\"activityRoot\":null}]}";

    /// <summary>Writes a ledger matching the pending marker's migration id.</summary>
    private static void WriteLedger(
        string source,
        string target,
        params string[] committed)
    {
        string pending = File.ReadAllText(Path.Combine(
            source,
            "mode-switch-pending.json"));
        using JsonDocument document = JsonDocument.Parse(pending);
        string migrationId = document.RootElement
            .GetProperty("migrationId")
            .GetString()!;
        File.WriteAllText(
            Path.Combine(target, "data-migration-ledger.json"),
            JsonSerializer.Serialize(new
            {
                migrationId,
                sourceRoot = Path.GetFullPath(source),
                committed,
            }));
    }

    [TestMethod]
    public void StagingCleanupOnlyTouchesTopLevelGuidSuffixedEntries()
    {
        (string source, string target) = CreateRoots("source", "target");
        // The outgoing root only holds the pending marker, so the migration
        // itself is a no-op; the target root carries staging leftovers plus a
        // user file whose name merely looks like one.
        DataRootMigrationService.Arm(source, target, true);
        Directory.CreateDirectory(target);
        string staleStaging = Path.Combine(
            target,
            "shell.migrating-" + new string('a', 32));
        Directory.CreateDirectory(staleStaging);
        File.WriteAllText(
            Path.Combine(staleStaging, "partial.txt"),
            "partial");
        string userLookalike = Path.Combine(
            target,
            "report.migrating-backup.txt");
        File.WriteAllText(userLookalike, "user data");
        string nonHexLookalike = Path.Combine(
            target,
            "already-moved.migrating-not-a-guid");
        Directory.CreateDirectory(nonHexLookalike);

        DataRootMigrationService.ApplyIfNeeded(target, source);

        Assert.IsFalse(Directory.Exists(staleStaging),
            "A real staging leftover (top level, GUID suffix) is removed.");
        Assert.IsTrue(File.Exists(userLookalike),
            "User files with lookalike names are never touched.");
        Assert.IsTrue(Directory.Exists(nonHexLookalike),
            "Non-GUID-suffixed entries are never touched.");
    }

    [TestMethod]
    public void PortableRelocationRewritesRegisteredPathsAfterAMove()
    {
        (string oldRoot, string newRoot) = CreateRoots("old-location", "new-location");
        string workspaceId = "11111111-1111-4111-8111-111111111111";
        string managedRoot = Path.Combine(
            oldRoot, "shell", "workspaces", workspaceId);
        Directory.CreateDirectory(Path.Combine(managedRoot, ".vibetable"));
        File.WriteAllText(
            Path.Combine(managedRoot, ".vibetable", "workspace.json"),
            ManifestJson(workspaceId));
        Directory.CreateDirectory(Path.Combine(oldRoot, "shell"));
        File.WriteAllText(
            Path.Combine(oldRoot, "shell", "workspace-registry-v2.json"),
            RegistryJson(managedRoot, workspaceId));
        // The whole tree physically moved to the new location.
        Directory.CreateDirectory(newRoot);
        CopyTree(oldRoot, newRoot);
        File.WriteAllText(
            Path.Combine(newRoot, "data-root-location.json"),
            JsonSerializer.Serialize(new { dataRoot = Path.GetFullPath(oldRoot) }));

        DataRootMigrationService.RelocatePortableRegistry(newRoot);

        string registry = File.ReadAllText(Path.Combine(
            newRoot, "shell", "workspace-registry-v2.json"));
        StringAssert.Contains(
            registry,
            Path.Combine(newRoot, "shell", "workspaces", workspaceId)
                .Replace("\\", "\\\\"),
            "Registered roots follow the moved portable folder.");
        using JsonDocument record = JsonDocument.Parse(File.ReadAllText(
            Path.Combine(newRoot, "data-root-location.json")));
        Assert.AreEqual(
            Path.GetFullPath(newRoot),
            record.RootElement.GetProperty("dataRoot").GetString(),
            "The remembered location tracks the current root.");
    }

    [TestMethod]
    public void PortableRelocationKeepsExternalPathsAndFailsOnIdentityMismatch()
    {
        (string oldRoot, string newRoot) = CreateRoots("old-location", "new-location");
        string workspaceId = "11111111-1111-4111-8111-111111111111";
        string managedRoot = Path.Combine(
            oldRoot, "shell", "workspaces", workspaceId);
        Directory.CreateDirectory(Path.Combine(managedRoot, ".vibetable"));
        File.WriteAllText(
            Path.Combine(managedRoot, ".vibetable", "workspace.json"),
            ManifestJson("33333333-3333-4333-8333-333333333333"));
        Directory.CreateDirectory(Path.Combine(oldRoot, "shell"));
        File.WriteAllText(
            Path.Combine(oldRoot, "shell", "workspace-registry-v2.json"),
            RegistryWithExternalEntry(managedRoot, workspaceId));
        Directory.CreateDirectory(newRoot);
        CopyTree(oldRoot, newRoot);
        File.WriteAllText(
            Path.Combine(newRoot, "data-root-location.json"),
            JsonSerializer.Serialize(new { dataRoot = Path.GetFullPath(oldRoot) }));
        string registryBefore = File.ReadAllText(Path.Combine(
            newRoot, "shell", "workspace-registry-v2.json"));

        DataRootMigrationService.DataRootMigrationException failure =
            Assert.ThrowsExactly<DataRootMigrationService.DataRootMigrationException>(
                () => DataRootMigrationService.RelocatePortableRegistry(newRoot));

        Assert.AreEqual(
            "data.migration_workspace_identity_mismatch",
            failure.ErrorCode);
        Assert.AreEqual(
            registryBefore,
            File.ReadAllText(Path.Combine(
                newRoot,
                "shell",
                "workspace-registry-v2.json")),
            "A failed relocation leaves the registry untouched.");
    }

    [TestMethod]
    public void PortableRelocationWithoutRecordOnlyRemembersTheRoot()
    {
        (string _, string newRoot) = CreateRoots("old-location", "new-location");
        Directory.CreateDirectory(newRoot);

        DataRootMigrationService.RelocatePortableRegistry(newRoot);

        Assert.IsTrue(File.Exists(Path.Combine(
            newRoot,
            "data-root-location.json")),
            "The current location is remembered for the next move.");
    }

    private static void CopyTree(string source, string target)
    {
        foreach (string file in Directory.GetFiles(
                     source, "*", SearchOption.TopDirectoryOnly))
        {
            File.Copy(file, Path.Combine(target, Path.GetFileName(file)));
        }
        foreach (string directory in Directory.GetDirectories(
                     source, "*", SearchOption.TopDirectoryOnly))
        {
            string child = Path.Combine(target, Path.GetFileName(directory));
            Directory.CreateDirectory(child);
            CopyTree(directory, child);
        }
    }

    [TestMethod]
    public void LegacyWebView2ProfileIsCarriedToItsNewName()
    {
        (string dataRoot, string _) = CreateRoots("data", "unused");
        string legacy = Path.Combine(dataRoot, "webview2-udd");
        Directory.CreateDirectory(Path.Combine(legacy, "EBWebView", "Default"));
        File.WriteAllText(
            Path.Combine(legacy, "EBWebView", "Default", "Local Storage"),
            "renderer settings");

        DataRootMigrationService.MigrateLegacyWebView2Profile(
            new HostStartupOptions(),
            dataRoot,
            standardRoot: Path.Combine(_root, "standard"));

        Assert.IsTrue(File.Exists(Path.Combine(
                dataRoot,
                "webview2-user-data",
                "EBWebView",
                "Default",
                "Local Storage")),
            "The stored renderer profile moves to its new name.");
        Assert.IsFalse(Directory.Exists(legacy));
    }

    [TestMethod]
    public void LegacyWebView2ProfileInStandardRootMovesIntoPortableRoot()
    {
        (string dataRoot, _) = CreateRoots("portable-data", "unused");
        string standardRoot = Path.Combine(_root, "standard", "VibeTable");
        string legacy = Path.Combine(standardRoot, "webview2-udd");
        Directory.CreateDirectory(Path.Combine(legacy, "EBWebView"));
        File.WriteAllText(
            Path.Combine(legacy, "EBWebView", "Local State"),
            "profile");

        DataRootMigrationService.MigrateLegacyWebView2Profile(
            new HostStartupOptions(),
            dataRoot,
            standardRoot);

        Assert.IsTrue(File.Exists(Path.Combine(
                dataRoot,
                "webview2-user-data",
                "EBWebView",
                "Local State")));
        Assert.IsFalse(Directory.Exists(legacy));
    }

    [TestMethod]
    public void ExistingWebView2ProfileWinsOverLegacyLeftovers()
    {
        (string dataRoot, string standardRoot) = CreateRoots("data", "standard");
        string target = Path.Combine(dataRoot, "webview2-user-data");
        Directory.CreateDirectory(target);
        File.WriteAllText(Path.Combine(target, "fresh"), "fresh profile");
        string legacy = Path.Combine(dataRoot, "webview2-udd");
        Directory.CreateDirectory(legacy);

        DataRootMigrationService.MigrateLegacyWebView2Profile(
            new HostStartupOptions(),
            dataRoot,
            standardRoot);

        Assert.AreEqual(
            "fresh profile",
            File.ReadAllText(Path.Combine(target, "fresh")));
        Assert.IsTrue(Directory.Exists(legacy),
            "A legacy leftover is never deleted when the new profile exists.");
    }

    [TestMethod]
    public void RedirectedLaunchesNeverConsumeTheRealUserProfile()
    {
        (string dataRoot, string standardRoot) = CreateRoots("data", "standard");
        string legacy = Path.Combine(standardRoot, "webview2-udd");
        Directory.CreateDirectory(legacy);
        File.WriteAllText(Path.Combine(legacy, "Local State"), "real profile");

        DataRootMigrationService.MigrateLegacyWebView2Profile(
            new HostStartupOptions
            {
                TestMode = true,
                ReadinessDir = Path.Combine(_root, "readiness"),
            },
            dataRoot,
            standardRoot);
        DataRootMigrationService.MigrateLegacyWebView2Profile(
            new HostStartupOptions
            {
                DevelopmentDataRoot = Path.Combine(_root, "dev"),
            },
            dataRoot,
            standardRoot);

        Assert.IsTrue(File.Exists(Path.Combine(legacy, "Local State")),
            "Test/dev launches leave the real user profile untouched.");
        Assert.IsFalse(Directory.Exists(Path.Combine(
                dataRoot,
                "webview2-user-data")),
            "No profile is created inside the redirected root.");
    }

    private (string Source, string Target) CreateRoots(
        string sourceName,
        string targetName)
    {
        string source = Path.Combine(_root, sourceName);
        string target = Path.Combine(_root, targetName);
        Directory.CreateDirectory(source);
        return (source, target);
    }
}
