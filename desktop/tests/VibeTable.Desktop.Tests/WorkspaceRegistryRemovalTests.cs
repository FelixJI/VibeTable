using System.Text.Json;
using VibeTable.Contracts;
using VibeTable.Infrastructure.Workspace;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class WorkspaceRegistryRemovalTests
{
    [TestMethod]
    public async Task RemovedWorkspaceCanBeRegisteredAgainWithTheSameManifestAndFiles()
    {
        using var fixture = new WorkspaceRegistryTopologyTestContext("vibetable-unregister-");
        var workspace = fixture.AddDirectWorkspace("Local files");
        var parameters = new { workspaceId = workspace.WorkspaceId };
        string document = Path.Combine(WorkspaceLayout.Paths(workspace.SelectedRoot).Files, "example.txt");
        File.WriteAllText(document, "retained");

        await fixture.DispatchAsync("workspace.remove", parameters);

        Assert.IsEmpty(fixture.Registry.List());
        Assert.AreEqual("retained", File.ReadAllText(document));
        fixture.Picker.SelectedRoot = workspace.SelectedRoot;
        await fixture.DispatchAsync("workspace.register", new
        {
            selectedRootGrant = "host-picker://workspace-root",
        });

        var entry = fixture.Registry.List().Single();
        Assert.AreEqual(workspace.WorkspaceId, entry.WorkspaceId);
        Assert.AreEqual(workspace.SelectedRoot, entry.SelectedRoot);
        Assert.AreEqual("retained", File.ReadAllText(document));
    }

    [TestMethod]
    public async Task IncorrectNameConsumesDeletePlanAndPreservesBothWorkspaces()
    {
        using var fixture = new WorkspaceRegistryTopologyTestContext("vibetable-delete-plan-");
        var selected = fixture.AddDirectWorkspace("Selected");
        var other = fixture.AddDirectWorkspace("Neighbour");
        var parameters = new { workspaceId = selected.WorkspaceId };
        async Task<Guid> Plan()
        {
            var response = await fixture.DispatchAsync("workspace.planDelete", parameters);
            var result = JsonSerializer.SerializeToElement(response.Result);
            Assert.IsTrue(result.GetProperty("requiresTypedName").GetBoolean());
            Assert.AreEqual(selected.DisplayName, result.GetProperty("displayName").GetString());
            return result.GetProperty("planId").GetGuid();
        }
        Guid original = await Plan();
        var wrong = await Assert.ThrowsExactlyAsync<WorkspaceRegistryException>(() =>
            fixture.DispatchAsync("workspace.applyDelete", new { planId = original, confirmation = other.DisplayName }));
        Assert.AreEqual("workspace.delete_confirmation_invalid", wrong.Code);
        var stale = await Assert.ThrowsExactlyAsync<WorkspaceRegistryException>(() =>
            fixture.DispatchAsync("workspace.applyDelete", new { planId = original, confirmation = selected.DisplayName }));
        Assert.AreEqual("workspace.delete_plan_stale", stale.Code);
        Assert.IsTrue(Directory.Exists(selected.SelectedRoot));

        await fixture.DispatchAsync("workspace.applyDelete", new { planId = await Plan(), confirmation = selected.DisplayName });

        Assert.IsFalse(Directory.Exists(selected.SelectedRoot));
        Assert.AreEqual(other.WorkspaceId, fixture.Registry.List().Single().WorkspaceId);
        Assert.AreEqual(other.WorkspaceId, WorkspaceLayout.ReadManifest(other.SelectedRoot).WorkspaceId);
    }

    [TestMethod]
    [DataRow("workspace.remove")]
    [DataRow("workspace.planDelete")]
    public async Task OpenWorkspaceMustCloseBeforeRemoval(string method)
    {
        using var fixture = new WorkspaceRegistryTopologyTestContext("vibetable-active-removal-");
        var opened = fixture.AddDirectWorkspace("Active");
        fixture.Session.CurrentSession = fixture.Session.CurrentSession with
        {
            WorkspaceId = opened.WorkspaceId,
            State = WorkspaceSessionState.OpenedWritable,
            Writable = true,
        };

        var error = await Assert.ThrowsExactlyAsync<WorkspaceRegistryException>(() =>
            fixture.DispatchAsync(method, new { workspaceId = opened.WorkspaceId }));

        Assert.AreEqual("workspace.session_open", error.Code);
        Assert.AreEqual(opened.WorkspaceId, fixture.Registry.List().Single().WorkspaceId);
        Assert.IsTrue(Directory.Exists(opened.SelectedRoot));
    }
}
