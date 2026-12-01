using System.Net;
using System.Text;
using System.Text.Json;
using VibeTable.Contracts;
using VibeTable.Desktop.Services;
using VibeTable.Infrastructure.PocketBase;
using VibeTable.Infrastructure.Workspace;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class SnapshotPackageTransferTests
{
    private readonly string _root = Path.Combine(
        Path.GetTempPath(), "vibetable-snapshot-transfer-" + Guid.NewGuid().ToString("N"));

    [TestCleanup]
    public void Cleanup()
    {
        if (Directory.Exists(_root))
            Directory.Delete(_root, recursive: true);
    }

    [TestMethod]
    public async Task FailedInitializationRemovesOnlyNewTargetAndLeavesRegistryEmpty()
    {
        var registry = new WorkspaceRegistry(_root);
        await using var sessions = new WorkspaceSessionManager(registry, new UnusedRuntime());
        await using var broker = CreateBroker(registry, sessions);
        string imported = Path.Combine(_root, "imported-workspaces");
        string preserved = Path.Combine(imported, "user-directory");
        Directory.CreateDirectory(preserved);
        var operation = Guid.NewGuid();
        var grant = new WorkspaceSidecarPathGrant(
            $"host-path-grant://{operation:D}", "snapshot.inspectPackage", operation,
            "snapshot-import", Path.Combine(_root, "source.vtsnapshot"));
        JsonElement parameters = JsonSerializer.SerializeToElement(new
        {
            pathGrant = grant.GrantId,
            credential = (string?)null,
        });

        await Assert.ThrowsExactlyAsync<FileNotFoundException>(() =>
            broker.InspectAsync("inspect", default, parameters, grant, CancellationToken.None));

        CollectionAssert.AreEqual(new[] { preserved }, Directory.GetFileSystemEntries(imported));
        Assert.IsEmpty(registry.List());
        Assert.IsNull(sessions.Current.WorkspaceId);
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task FailedSnapshotCopyRemovesItsTransferAndLeavesTheWorkspaceClosed(bool exported)
    {
        var registry = new WorkspaceRegistry(_root);
        await using var sessions = new WorkspaceSessionManager(registry, new UnusedRuntime());
        await using var broker = CreateBroker(registry, sessions);
        Guid operationId = Guid.NewGuid();
        Guid workspaceId = Guid.NewGuid();
        Guid snapshotId = Guid.NewGuid();
        JsonElement wire = JsonSerializer.SerializeToElement(new
        {
            scope = "workspace", workspaceId, sessionEpoch = 7, operationId, sequence = 4,
        });
        using var source = new WorkspaceV2HttpGateway(
            () => new PocketBaseAdminContext(
                new Uri("http://127.0.0.1:43125/api/vibetable/v1/admin/bootstrap"),
                new Uri("http://127.0.0.1:43125/"), "X-VibeTable-Session", "test"),
            new PackageExport(wire, exported));
        var parameters = JsonSerializer.SerializeToElement(new { snapshotId });

        Task<SnapshotOpenAsNewPlan> stage = broker.StageOpenAsNewAsync(source, "copy", wire, parameters, CancellationToken.None);
        string imported = Path.Combine(_root, "imported-workspaces");
        if (exported)
        {
            await Assert.ThrowsExactlyAsync<FileNotFoundException>(() => stage);
            Assert.IsEmpty(Directory.GetFileSystemEntries(imported));
        }
        else
        {
            var error = await Assert.ThrowsExactlyAsync<WorkspaceRegistryException>(() => stage);
            Assert.AreEqual("snapshot.package_response_invalid", error.Code);
            Assert.IsFalse(Directory.Exists(imported));
        }
        Assert.IsEmpty(Directory.GetFileSystemEntries(Path.Combine(_root, "snapshot-transfers")));
        Assert.IsEmpty(registry.List());
        Assert.IsNull(sessions.Current.WorkspaceId);
    }

    [TestMethod]
    public async Task StaleImportPlanCleansOnlyItsOwnedTransfer()
    {
        var registry = new WorkspaceRegistry(_root);
        await using var sessions = new WorkspaceSessionManager(registry, new UnusedRuntime());
        await using var broker = CreateBroker(registry, sessions);
        string transfers = Path.Combine(_root, "snapshot-transfers");
        string owned = SnapshotPackageBroker.CreateTransferDirectory(transfers);
        string retained = SnapshotPackageBroker.CreateTransferDirectory(transfers);
        string nested = Directory.CreateDirectory(Path.Combine(owned, "temp")).FullName;
        File.WriteAllText(Path.Combine(nested, "package.vtsnapshot"), "partial package");
        var plan = new SnapshotOpenAsNewPlan(Guid.NewGuid(), Guid.NewGuid(), owned);

        var error = await Assert.ThrowsExactlyAsync<WorkspaceRegistryException>(() =>
            broker.CompleteOpenAsNewAsync(plan, "import", CancellationToken.None));

        Assert.AreEqual("snapshot.import_plan_stale", error.Code);
        CollectionAssert.AreEqual(new[] { retained }, Directory.GetDirectories(transfers));
        Assert.IsEmpty(registry.List());
    }

    private SnapshotPackageBroker CreateBroker(WorkspaceRegistry registry, WorkspaceSessionManager sessions)
    {
        var policy = WorkspaceProviderPolicy.CreateForTests(
            new Dictionary<WorkspaceStorageKind, bool> { [WorkspaceStorageKind.Fixed] = true },
            (_, _, _) => new WorkspaceStorageObservation(WorkspaceStorageKind.Fixed,
                WorkspaceCoordinationStrength.Strong, 1024, false, DateTimeOffset.UtcNow));
        return new SnapshotPackageBroker(
            () => throw new FileNotFoundException("Test sidecar is unavailable."),
            () => throw new AssertFailedException("Unexpected backend launch."),
            policy, registry, sessions, _root);
    }

    private sealed class UnusedRuntime : IWorkspaceRuntimeFactory
    {
        public IWorkspaceRuntime Create(WorkspaceRegistryEntryV2 workspace, ulong sessionEpoch)
            => throw new AssertFailedException("Unexpected workspace activation.");
    }

    private sealed class PackageExport(JsonElement wire, bool exported) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request, CancellationToken cancellationToken)
        {
            string grant = request.Headers.GetValues("X-VibeTable-Path-Grant").Single().Replace('-', '+').Replace('_', '/');
            using var payload = JsonDocument.Parse(Convert.FromBase64String(grant.PadRight((grant.Length + 3) / 4 * 4, '=')));
            Assert.AreEqual("snapshot-export", payload.RootElement.GetProperty("purpose").GetString());
            if (exported) File.WriteAllText(payload.RootElement.GetProperty("path").GetString()!, "exported snapshot");
            string response = JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0",
                id = "copy:export",
                wire,
                result = new { displayName = "export.vtsnapshot", sha256 = "test" },
            });
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(response, Encoding.UTF8, "application/json"),
            });
        }
    }
}
