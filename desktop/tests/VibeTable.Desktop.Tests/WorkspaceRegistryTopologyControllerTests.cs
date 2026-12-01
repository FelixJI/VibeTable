using VibeTable.Contracts;
using VibeTable.Desktop.Services;
using VibeTable.Infrastructure.Workspace;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class WorkspaceRegistryTopologyControllerTests
{
    [TestMethod]
    public async Task MirroredWorkspaceCanBeRelocatedAndReregisteredWithoutLosingItsActivityRoot()
    {
        using var context = new WorkspaceRegistryTopologyTestContext("vibetable-mirrored-relocate-");
        var selected = Path.Combine(context.Root, "replica");
        context.Picker.SelectedRoot = selected;
        await context.DispatchAsync("workspace.create", new
        {
            displayName = "Shared", locationPolicy = "other", selectedRootGrant = "host-picker://workspace-root",
            storageMode = "mirrored", encryptionMode = "convenient", userMarkedSync = false,
        });
        var original = context.Registry.List().Single();
        Assert.IsNotNull(original.ActivityRoot);
        Assert.IsNotNull(original.LastSyncAt);
        string relocated = Path.Combine(context.Root, "moved");
        Directory.Move(selected, relocated);
        context.Picker.SelectedRoot = relocated;

        var changed = await context.DispatchAsync("workspace.relink", new
        {
            workspaceId = original.WorkspaceId, selectedRootGrant = "host-picker://workspace-root",
        });
        Assert.IsTrue(changed.BootstrapChanged);
        var linked = context.Registry.List().Single();
        Assert.AreEqual(relocated, linked.SelectedRoot);
        Assert.AreEqual(original.ActivityRoot, linked.ActivityRoot);
        Assert.AreEqual(WorkspaceCoordinationStrength.Advisory, linked.CoordinationStrength);
        Assert.IsFalse(linked.PendingSync);

        await context.DispatchAsync("workspace.remove", new { workspaceId = original.WorkspaceId });
        await context.DispatchAsync("workspace.register", new { selectedRootGrant = "host-picker://workspace-root" });
        var registered = context.Registry.List().Single();
        Assert.AreEqual(original.WorkspaceId, registered.WorkspaceId);
        Assert.AreEqual(original.ActivityRoot, registered.ActivityRoot);
        Assert.IsNotNull(registered.LastSnapshotAt);
        Assert.IsFalse(registered.PendingSync);
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task ProtectedWorkspacePublishesOnlyAfterConfirmingItsRecoveryKey(bool confirm)
    {
        var recovery = new RecoveryPrompt(null) { Confirm = confirm };
        using var context = new WorkspaceRegistryTopologyTestContext("vibetable-protected-create-", recovery, recovery);
        var selected = Path.Combine(context.Root, "selected");
        context.Picker.SelectedRoot = selected;
        var request = new
        {
            displayName = "Protected", locationPolicy = "other", selectedRootGrant = "host-picker://workspace-root",
            storageMode = "mirrored", encryptionMode = "protected", userMarkedSync = false,
        };
        if (confirm)
        {
            await context.DispatchAsync("workspace.create", request);
            Assert.AreEqual(recovery.Initialized!.WorkspaceId, context.Registry.List().Single().WorkspaceId);
            Assert.IsTrue(Directory.Exists(selected));
        }
        else
        {
            await Assert.ThrowsExactlyAsync<OperationCanceledException>(() => context.DispatchAsync("workspace.create", request));
            Assert.IsEmpty(context.Registry.List());
            Assert.IsFalse(Directory.Exists(selected));
            Assert.IsFalse(Directory.Exists(recovery.Initialized!.ActivityRoot));
        }
        Assert.AreEqual(("Protected", "fixture-recovery-key"), recovery.Presented);
    }

    [TestMethod]
    [DataRow(true)]
    [DataRow(false)]
    public async Task LockedWorkspaceRetriesOnlyAfterRecoveryWasAccepted(bool accept)
    {
        var recovery = new RecoveryPrompt(accept ? "test-recovery-material" : null);
        using var context = new WorkspaceRegistryTopologyTestContext("vibetable-locked-open-", recovery, recovery);
        var entry = context.AddDirectWorkspace("Locked");
        var ready = OpenSession(entry.WorkspaceId, 19);
        int opens = 0;
        context.Session.Open = (_, _, _, _) => ++opens == 1
            ? Task.FromException<WorkspaceSessionV2>(new InvalidOperationException("startup",
                new WorkspaceRegistryException("repository.key_missing", "missing key")))
            : Task.FromResult(ready);
        var open = context.Controller.OpenAsync(entry.WorkspaceId, WorkspaceOpenMode.Writable, true, CancellationToken.None);

        if (accept)
        {
            Assert.AreSame(ready, await open);
            Assert.AreEqual((entry.WorkspaceId, "test-recovery-material"), recovery.Unlock);
            Assert.AreEqual(2, opens);
        }
        else
        {
            var error = await Assert.ThrowsExactlyAsync<WorkspaceRegistryException>(() => open);
            Assert.AreEqual("repository.recovery_cancelled", error.Code);
            Assert.IsNull(recovery.Unlock);
            Assert.AreEqual(1, opens);
        }
        Assert.AreEqual(entry.DisplayName, recovery.PromptedFor);
    }

    private sealed class RecoveryPrompt(string? input) : IWorkspaceRepositoryRecoveryUi, IWorkspaceRepositoryOnboardingPort
    {
        internal string? PromptedFor { get; private set; }
        internal (Guid Id, string Key)? Unlock { get; private set; }
        public string? PromptRecoveryKey(string workspaceName)
        {
            PromptedFor = workspaceName;
            return input;
        }
        public Task UnlockAsync(WorkspaceRegistryEntryV2 workspace, string key, CancellationToken token)
        {
            Unlock = (workspace.WorkspaceId, key);
            return Task.CompletedTask;
        }

        internal bool Confirm { get; init; }
        internal WorkspaceRegistryEntryV2? Initialized { get; private set; }
        internal (string Name, string Key)? Presented { get; private set; }

        public void ConfirmRecoveryKey(string workspaceName, string recoveryKey)
        {
            Presented = (workspaceName, recoveryKey);
            if (!Confirm) throw new OperationCanceledException();
        }

        public Task<WorkspaceRepositoryInitialization> InitializeAsync(WorkspaceRegistryEntryV2 workspace, CancellationToken token)
        {
            Initialized = workspace;
            return Task.FromResult(new WorkspaceRepositoryInitialization(workspace.WorkspaceId, WorkspaceEncryptionMode.Protected,
                "fixture-recovery-key"));
        }
    }

    [TestMethod]
    public async Task OpenPreservesSuccessFailureAndCancellationAtModuleInterface()
    {
        using var fixture = new WorkspaceRegistryTopologyTestContext(
            "vibetable-topology-open-");
        Guid workspaceId = Guid.NewGuid();
        WorkspaceSessionV2 opened = OpenSession(workspaceId, 19);
        fixture.Session.Open = (_, _, _, _) => Task.FromResult(opened);

        WorkspaceSessionV2 result = await fixture.Controller.OpenAsync(
            workspaceId,
            WorkspaceOpenMode.Writable,
            switching: true,
            CancellationToken.None);

        Assert.AreSame(opened, result);
        Assert.AreEqual((workspaceId, true), fixture.Session.LastOpen);

        fixture.Session.Open = (_, _, _, _) =>
            Task.FromException<WorkspaceSessionV2>(
                new InvalidOperationException("failed"));
        await Assert.ThrowsExactlyAsync<InvalidOperationException>(() =>
            fixture.Controller.OpenAsync(
                workspaceId,
                WorkspaceOpenMode.Writable,
                switching: false,
                CancellationToken.None));

        fixture.Session.Open = (_, _, _, token) =>
            Task.FromCanceled<WorkspaceSessionV2>(token);
        using var cancelled = new CancellationTokenSource();
        cancelled.Cancel();
        await Assert.ThrowsExactlyAsync<TaskCanceledException>(() =>
            fixture.Controller.OpenAsync(
                workspaceId,
                WorkspaceOpenMode.Writable,
                switching: false,
                cancelled.Token));
    }

    private static WorkspaceSessionV2 OpenSession(Guid workspaceId, ulong epoch) => new()
    {
        ContractVersion = WorkspaceV2Json.ContractVersion,
        WorkspaceId = workspaceId,
        SessionEpoch = epoch,
        State = WorkspaceSessionState.OpenedWritable,
        OpenMode = WorkspaceOpenMode.Writable,
        Writable = true,
        Provisional = false,
        Phase = WorkspaceSessionPhase.Idle,
        ErrorCode = null,
    };
}
