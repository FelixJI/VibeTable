using System.Text.Json;
using VibeTable.Contracts;
using VibeTable.Desktop.Services;
using VibeTable.Infrastructure.Workspace;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class PluginRequestDispatcherTests
{
    private static PluginProjectContext ReadyContext() => new("project-1", "1", 1);

    [TestMethod]
    [DataRow("workspace")]
    [DataRow("epoch")]
    [DataRow("request")]
    [DataRow("emission")]
    public async Task RecoveredTaskHistoryCannotCrossWorkspaceEpochOrPublicationGate(string retired)
    {
        var reply = new RecordingReplySink(); var surfaces = new PluginSurfaceSessionManager();
        using var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var dispatcher = new PluginRequestDispatcher(reply, surfaces, new FakePluginPackageSourcePicker(null), resources,
            githubSource: null, projectContext: ReadyContext,
            sharedReadEmitGate: _ => publish => retired != "emission" && publish());
        dispatcher.SetProjectContext(ReadyContext()); dispatcher.SetWorkspaceContext(ReadyContext());
        var binding = dispatcher.Tasks.CaptureNative()!;
        dispatcher.Tasks.NativeTask(binding, new PluginRuntimeTaskSnapshot("private-task", "private-run", "com.acme.old", "1", "save",
            "project-1", null, 1, PluginRisk.Write, "running", false, null, null, null,
            InstallationId: "old-installation", InstallationRevision: 1, SurfaceToken: "old-surface"));
        dispatcher.Tasks.FinishNative("private-task", "succeeded");
        if (retired == "workspace") dispatcher.SetWorkspaceContext(new("project-2", "2", 2));
        if (retired == "epoch") dispatcher.SetWorkspaceContext(new("project-1", "2", 2));
        await dispatcher.DispatchAsync(Request("plugin.catalog.list", "recovered-catalog",
            retired == "request" ? """{"projectKey":"project-2"}""" : """{"projectKey":"project-1"}"""));
        Assert.IsNull(reply.NotificationPayload);
    }

    [TestMethod]
    [DataRow("succeeded")]
    [DataRow("aborted")]
    public async Task CatalogReadReprojectsHostReceiptLostDuringRendererDrainWithoutBackend(string state)
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        using var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var dispatcher = new PluginRequestDispatcher(reply, surfaces,
            new FakePluginPackageSourcePicker(null), resources, projectContext: ReadyContext);
        dispatcher.SetProjectContext(ReadyContext());
        dispatcher.SetWorkspaceContext(ReadyContext());
        var binding = dispatcher.Tasks.CaptureNative()!;
        var task = new PluginRuntimeTaskSnapshot("drain-task", "drain-run", "com.acme.old", "1.0.0", "save",
            "project-1", null, 1, PluginRisk.Write, "running", false, null, null, null,
            InstallationId: "original-installation", InstallationRevision: 7, SurfaceToken: "retired-surface");
        dispatcher.Tasks.NativeTask(binding, task, nativeOnlyApproval: true);
        // The renderer generation is sealed while drain settles this task;
        // its original notification cannot reach the newly bootstrapped page.
        var error = state == "aborted" ? new PluginRuntimeSafeError("vibetable.plugin-error.v1", "plugin_commit_unknown",
            "请核对数据；请勿重复执行", "none", task.PluginId, task.ActionId, task.RunId,
            new Dictionary<string, JsonElement>(), null) : null;
        dispatcher.Tasks.FinishNative(task.TaskId, state, error: error);
        for (int attempt = 0; attempt < 2; attempt++)
        {
            await dispatcher.DispatchAsync(Request("plugin.catalog.list", "new-renderer-catalog",
                """{"projectKey":"project-1"}"""));
            var restored = Assert.IsInstanceOfType<PluginEventEnvelope>(reply.NotificationPayload);
            var snapshot = restored.Snapshot.Deserialize<PluginRuntimeTaskSnapshot>(new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
            Assert.AreEqual("plugin.task.changed", reply.NotificationType);
            Assert.AreEqual(state, snapshot.State);
            Assert.AreEqual("original-installation", snapshot.InstallationId);
            Assert.AreEqual(7, snapshot.InstallationRevision);
            Assert.AreEqual("retired-surface", snapshot.SurfaceToken);
            Assert.AreEqual(task.TaskId, snapshot.TaskId);
            Assert.IsNull(dispatcher.Tasks.FinishNative(task.TaskId, "cancelled"));
        }
    }

    [TestMethod]
    public async Task AuthorityBindsUpgradeTargetAndUpgradeLeaseCannotBeUsedAsInstall()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        using var gateway = new FakePluginGateway();
        var authority = gateway.CatalogSnapshot with { InstallationId = "authority-record", Revision = 9 };
        using var dispatcher = new PluginRequestDispatcher(reply, surfaces,
            new FakePluginPackageSourcePicker(@"C:\trusted\clean.vtplugin"),
            new PluginWebViewResourceHost(new PluginResourceHost(), surfaces), projectContext: ReadyContext,
            sharedRpc: (_, _, _) => Task.FromResult(JsonSerializer.SerializeToElement(new[] { authority })));
        dispatcher.SetGateway(gateway);
        await dispatcher.DispatchAsync(Request("plugin.install.inspect", "inspect-target",
            """{"projectKey":"project-1","projectRevision":"1","sourceLocation":"host-picker"}"""));
        var plan = Assert.IsInstanceOfType<PluginRuntimeInstallPlan>(reply.Payload);
        Assert.AreEqual("authority-record", plan.TargetInstallationId);
        Assert.AreEqual(9, plan.TargetRevision);
        await dispatcher.DispatchAsync(Request("plugin.lifecycle.upgrade", "upgrade-target",
            $$"""{"projectKey":"project-1","pluginId":"com.acme.clean","planId":"{{plan.PlanId}}","projectRevision":"1","targetInstallationId":"forged"}"""));
        Assert.AreEqual("authority-record", gateway.UpgradeRequest!.Plan.TargetInstallationId);
        Assert.AreEqual(9, gateway.UpgradeRequest.Plan.TargetRevision);
        await dispatcher.DispatchAsync(Request("plugin.install.inspect", "inspect-target-again",
            """{"projectKey":"project-1","projectRevision":"1","sourceLocation":"host-picker"}"""));
        plan = Assert.IsInstanceOfType<PluginRuntimeInstallPlan>(reply.Payload);
        await dispatcher.DispatchAsync(Request("plugin.install.commit", "install-target",
            $$"""{"planId":"{{plan.PlanId}}","projectRevision":"1"}"""));
        Assert.AreEqual("PLUGIN_INSTALL_PLAN_STALE", reply.FailureCode);
        Assert.IsNull(gateway.CommitRequest);
    }

    [TestMethod]
    [DataRow("uninstall-notification")]
    [DataRow("uninstall-conflict")]
    [DataRow("empty-authority")]
    [DataRow("same-package-replacement")]
    public async Task InstallationRetirementClosesUnmountedSurfaceAndReinstallationGetsNewToken(string transition)
    {
        string root = Path.Combine(Path.GetTempPath(), $"vibetable-retire-install-{Guid.NewGuid():N}");
        try
        {
            Directory.CreateDirectory(root);
            var action = new PluginRuntimeAction("open-app", new Dictionary<string, string>(),
                new Dictionary<string, string>(), "local", PluginRisk.Read, "manual", [],
                JsonSerializer.SerializeToElement(new { }), null, null, null, null, "application", "ui/index.html");
            var old = FakePluginGateway.DefaultSnapshot with
            {
                Revision = 4, InstallationId = "old-record",
                Manifest = FakePluginGateway.DefaultSnapshot.Manifest with
                {
                    Schema = "vibetable.plugin-manifest.v2",
                    Compatibility = JsonSerializer.SerializeToElement(new { pluginApi = "3.x" }), Actions = [action],
                },
            };
            var replacement = old with { Revision = 2, InstallationId = "new-record" };
            using (var package = System.IO.Compression.ZipFile.Open(PluginRetainedPackage.PathFor(root, old.PackageHash)!, System.IO.Compression.ZipArchiveMode.Create))
                package.CreateEntry("ui/index.html");
            var authority = new[] { old };
            var pendingUninstall = new TaskCompletionSource<PluginRuntimeUninstallResult>(TaskCreationOptions.RunContinuationsAsynchronously);
            using var gateway = new FakePluginGateway { CatalogSnapshot = old, PendingUninstall = pendingUninstall };
            var reply = new RecordingReplySink();
            var surfaces = new PluginSurfaceSessionManager();
            var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
            using var dispatcher = new PluginRequestDispatcher(reply, surfaces,
                new FakePluginPackageSourcePicker(null), resources, projectContext: ReadyContext,
                sharedRpc: (_, _, _) => Task.FromResult(JsonSerializer.SerializeToElement(authority)), packageCacheRoot: _ => root);
            dispatcher.SetGateway(gateway);
            await dispatcher.DispatchAsync(Request("plugin.catalog.list", "old-catalog", """{"projectKey":"project-1"}"""));
            string oldToken = Assert.IsInstanceOfType<PluginRuntimeSnapshot[]>(reply.Payload).Single().Manifest.Actions.Single().SurfaceToken!;
            var closed = new List<string>(); surfaces.Closed += closed.Add;
            if (transition is "uninstall-notification" or "uninstall-conflict")
            {
                Task uninstall = dispatcher.DispatchAsync(Request("plugin.lifecycle.uninstall", "uninstall",
                    """{"projectKey":"project-1","pluginId":"com.acme.clean","installationId":"old-record","expectedRevision":4,"cleanupPrivateSettings":false}"""));
                dispatcher.ProjectCatalogEvent(JsonSerializer.SerializeToElement(new PluginEventEnvelope(PluginContractVersions.Event,
                    "plugin.catalog.changed", old.ProjectKey, old.PluginId, old.Revision,
                    JsonSerializer.SerializeToElement(old, new JsonSerializerOptions(JsonSerializerDefaults.Web)))));
                if (transition == "uninstall-conflict")
                {
                    pendingUninstall.SetException(new InvalidOperationException("installation changed"));
                    await uninstall;
                    Assert.IsTrue(surfaces.IsActive(oldToken), "A rejected uninstall retired the live surface.");
                    Assert.IsNotNull(reply.FailureCode);
                    return;
                }
                pendingUninstall.SetResult(new PluginRuntimeUninstallResult(true, true)); await uninstall;
                Assert.IsFalse(surfaces.IsActive(oldToken), "A notification suppressed successful uninstall retirement.");
            }
            else
            {
                authority = transition == "empty-authority" ? [] : [replacement];
                await dispatcher.DispatchAsync(Request("plugin.catalog.list", "changed-catalog", """{"projectKey":"project-1"}"""));
                Assert.IsFalse(surfaces.IsActive(oldToken), "An absent or replaced installation kept its unmounted surface.");
            }
            Assert.AreEqual(1, closed.Count(token => token == oldToken));
            authority = [replacement];
            await dispatcher.DispatchAsync(Request("plugin.catalog.list", "replacement-catalog", """{"projectKey":"project-1"}"""));
            string token = Assert.IsInstanceOfType<PluginRuntimeSnapshot[]>(reply.Payload).Single().Manifest.Actions.Single().SurfaceToken!;
            Assert.AreNotEqual(oldToken, token, "Same-package reinstall reused the retired API token.");
            Assert.IsTrue(surfaces.TryGet(token, out var session)); Assert.IsNotNull(session);
            Assert.AreEqual("new-record", session.InstallationId);
        }
        finally { Directory.Delete(root, recursive: true); }
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task LateReadOrUninstallCannotRetireCommittedReplacement(bool lateUninstall)
    {
        string root = Path.Combine(Path.GetTempPath(), $"vibetable-reinstall-read-{Guid.NewGuid():N}");
        try
        {
            Directory.CreateDirectory(root);
            var action = new PluginRuntimeAction("open-app", new Dictionary<string, string>(),
                new Dictionary<string, string>(), "local", PluginRisk.Read, "manual", [],
                JsonSerializer.SerializeToElement(new { }), null, null, null, null, "application", "ui/index.html");
            var current = FakePluginGateway.DefaultSnapshot with
            {
                Revision = 2, InstallationId = "replacement-record",
                Manifest = FakePluginGateway.DefaultSnapshot.Manifest with
                {
                    Schema = "vibetable.plugin-manifest.v2",
                    Compatibility = JsonSerializer.SerializeToElement(new { pluginApi = "3.x" }), Actions = [action],
                },
            };
            var old = current with { Revision = 4, InstallationId = "retired-record", PackageHash = "sha256:" + new string('b', 64) };
            foreach (var snapshot in new[] { current, old })
            {
                using var package = System.IO.Compression.ZipFile.Open(PluginRetainedPackage.PathFor(root, snapshot.PackageHash)!, System.IO.Compression.ZipArchiveMode.Create);
                package.CreateEntry("ui/index.html");
            }
            var pendingList = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
            var pendingUninstall = new TaskCompletionSource<PluginRuntimeUninstallResult>(TaskCreationOptions.RunContinuationsAsynchronously);
            using var gateway = new FakePluginGateway { CatalogSnapshot = current, PendingUninstall = lateUninstall ? pendingUninstall : null };
            var reply = new RecordingReplySink();
            var surfaces = new PluginSurfaceSessionManager();
            var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
            bool initialCatalog = lateUninstall;
            bool inspectionRead = false;
            using var dispatcher = new PluginRequestDispatcher(reply, surfaces,
                new FakePluginPackageSourcePicker(@"C:\trusted\clean.vtplugin"), resources,
                projectContext: ReadyContext, sharedRpc: (_, _, _) => inspectionRead
                    ? Task.FromResult(JsonSerializer.SerializeToElement(Array.Empty<PluginRuntimeSnapshot>()))
                    : initialCatalog ? Task.FromResult(JsonSerializer.SerializeToElement(new[] { old })) : pendingList.Task, packageCacheRoot: _ => root);
            dispatcher.SetGateway(gateway);
            if (lateUninstall)
            {
                await dispatcher.DispatchAsync(Request("plugin.catalog.list", "initial-old-installation", """{"projectKey":"project-1"}"""));
                Assert.IsNotNull(Assert.IsInstanceOfType<PluginRuntimeSnapshot[]>(reply.Payload).Single().Manifest.Actions.Single().SurfaceToken);
                initialCatalog = false;
            }
            Task late = dispatcher.DispatchAsync(Request(lateUninstall ? "plugin.lifecycle.uninstall" : "plugin.catalog.list", "old",
                """{"projectKey":"project-1","pluginId":"com.acme.clean","projectRevision":"1","installationId":"retired-record","expectedRevision":4,"cleanupPrivateSettings":false}"""));
            inspectionRead = true;
            await dispatcher.DispatchAsync(Request("plugin.install.inspect", "inspect-replacement",
                """{"projectKey":"project-1","projectRevision":"1","sourceLocation":"host-picker"}"""));
            string planId = Assert.IsInstanceOfType<PluginRuntimeInstallPlan>(reply.Payload).PlanId;
            await dispatcher.DispatchAsync(Request("plugin.install.commit", "commit-replacement",
                $$"""{"planId":"{{planId}}","projectRevision":"1"}"""));
            var installed = Assert.IsInstanceOfType<PluginRuntimeSnapshot>(reply.Payload);
            string token = installed.Manifest.Actions.Single().SurfaceToken!;
            Assert.IsTrue(surfaces.IsActive(token));
            if (lateUninstall) pendingUninstall.SetResult(new PluginRuntimeUninstallResult(true, true));
            else pendingList.SetResult(JsonSerializer.SerializeToElement(new[] { old }));
            await late;
            Assert.IsTrue(surfaces.TryGet(token, out var session), "An old reply retired the committed replacement.");
            Assert.IsNotNull(session);
            Assert.AreEqual("replacement-record", session.InstallationId);
            if (!lateUninstall) Assert.AreEqual("PLUGIN_REQUEST_CANCELLED", reply.FailureCode);
        }
        finally { Directory.Delete(root, recursive: true); }
    }

    [TestMethod]
    public async Task PublicLifecycleMessagesReachDispatcherWithApprovedPlanWhileRollbackStaysInternal()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(reply, surfaces,
            new FakePluginPackageSourcePicker(@"C:\trusted\clean.vtplugin"), resources, projectContext: ReadyContext,
            sharedRpc: (_, _, _) => Task.FromResult(JsonSerializer.SerializeToElement(new[] { gateway.CatalogSnapshot })));
        dispatcher.SetGateway(gateway);
        Task routed = Task.CompletedTask;
        int calls = 0;
        var router = new WebMessageRouter(request => { calls++; routed = dispatcher.DispatchAsync(request); }) { IsReady = true };
        async Task Route(string type, string id, object payload)
        {
            Assert.IsNull(router.Route(JsonSerializer.Serialize(new { type, requestId = id, payload })), type);
            await routed;
            Assert.IsNull(reply.FailureCode, type);
            Assert.AreEqual(type, reply.ResponseType);
            Assert.AreEqual(id, reply.RequestId);
        }
        await Route("plugin.install.inspect", "inspect", new { projectKey = "project-1", projectRevision = "1", sourceLocation = "host-picker" });
        var plan = Assert.IsInstanceOfType<PluginRuntimeInstallPlan>(reply.Payload);
        await Route("plugin.lifecycle.upgrade", "upgrade", new { projectKey = "project-1", pluginId = "com.acme.clean", planId = plan.PlanId, projectRevision = "1" });
        Assert.AreEqual(plan.PlanId, gateway.UpgradeRequest!.Plan.PlanId);
        await Route("plugin.lifecycle.uninstall", "uninstall", new { projectKey = "project-1", pluginId = "com.acme.clean", installationId = "record-clean", expectedRevision = 1, cleanupPrivateSettings = false });
        Assert.AreEqual("com.acme.clean", gateway.UninstallRequest!.PluginId);
        Assert.IsFalse(gateway.UninstallRequest.CleanupPrivateSettings);
        var blocked = router.Route("""{"type":"plugin.lifecycle.rollback","requestId":"rollback","payload":{}}""");
        Assert.AreEqual("CAPABILITY_NOT_PUBLIC", blocked!.Payload!.Code);
        Assert.AreEqual(3, calls);
    }


    [TestMethod]
    public async Task NativeActionWithoutUsablePageIsUnavailableWithoutWorkerFallback()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        var snapshot = FakePluginGateway.DefaultSnapshot with
        {
            Manifest = FakePluginGateway.DefaultSnapshot.Manifest with
            {
                Schema = "vibetable.plugin-manifest.v2",
                Actions = [new PluginRuntimeAction("clean", new Dictionary<string, string>(), new Dictionary<string, string>(),
                    "local", PluginRisk.Write, "manual", [], JsonSerializer.SerializeToElement(new { }), null, null, null, null)],
                Compatibility = JsonSerializer.SerializeToElement(new { pluginApi = "3.x" }),
                Ui = JsonSerializer.SerializeToElement(new { customViews = Array.Empty<object>() }),
            },
        };
        using var dispatcher = new PluginRequestDispatcher(reply, surfaces,
            new FakePluginPackageSourcePicker(null), resources, projectContext: ReadyContext,
            sharedRpc: (_, _, _) => Task.FromResult(JsonSerializer.SerializeToElement(new[] { snapshot })));
        await dispatcher.DispatchAsync(Request("plugin.catalog.list", "catalog-native-empty", """{"projectKey":"project-1"}"""));
        await dispatcher.DispatchAsync(Request("plugin.action.describe", "describe-native-empty",
            """{"projectKey":"project-1","pluginId":"com.acme.clean","actionId":"clean","context":{"contract":"vibetable.command-context.v1","projectKey":"project-1","collection":null,"selectedKeys":[],"querySnapshot":null,"locale":"zh-CN","theme":"light","density":"comfortable","user":{},"hostVersion":"1.0.0"}}"""));
        var availability = Assert.IsInstanceOfType<PluginRuntimeActionAvailability>(reply.Payload);
        Assert.IsFalse(availability.Available);
        CollectionAssert.Contains(availability.Reasons.ToArray(), "plugin_surface_unavailable");
    }

    [TestMethod]
    public async Task SurfaceLifecycleDeclarationProjectsBackgroundOnlyUntilTheUserOpensTheApplication()
    {
        string root = Path.Combine(Path.GetTempPath(), $"vibetable-surface-lifecycle-{Guid.NewGuid():N}");
        try
        {
            Directory.CreateDirectory(root);
            PluginRuntimeAction Action(string actionId, string presentation) => new(actionId, new Dictionary<string, string>(),
                new Dictionary<string, string>(), "local", PluginRisk.Write, "manual", [], JsonSerializer.SerializeToElement(new { }), null, null, null, null,
                presentation, presentation == "headless" ? "worker.js" : "ui/index.html");
            var declared = FakePluginGateway.DefaultSnapshot with
            {
                InstallationId = "declared-record",
                Manifest = FakePluginGateway.DefaultSnapshot.Manifest with
                {
                    Schema = "vibetable.plugin-manifest.v2",
                    Compatibility = JsonSerializer.SerializeToElement(new { pluginApi = "3.x", surfaceLifecycle = PluginContractVersions.SurfaceLifecycle }),
                    Actions = [Action("app", "application"), Action("headless", "headless"), Action("entry", "surface")],
                },
            };
            var legacy = declared with
            {
                PluginId = "com.acme.legacy", InstallationId = "legacy-record", PackageHash = "sha256:" + new string('b', 64),
                Manifest = declared.Manifest with
                {
                    Compatibility = JsonSerializer.SerializeToElement(new { pluginApi = "3.x", surfaceLifecycle = "vibetable.plugin-surface-lifecycle.v0" }),
                    Actions = [Action("app", "application")],
                },
            };
            foreach (var snapshot in new[] { declared, legacy })
            {
                using var package = System.IO.Compression.ZipFile.Open(PluginRetainedPackage.PathFor(root, snapshot.PackageHash)!, System.IO.Compression.ZipArchiveMode.Create);
                {
                    package.CreateEntry("ui/index.html");
                    package.CreateEntry("worker.js");
                }
            }
            using var gateway = new FakePluginGateway { CatalogSnapshot = declared };
            var reply = new RecordingReplySink();
            var surfaces = new PluginSurfaceSessionManager();
            var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
            using var dispatcher = new PluginRequestDispatcher(reply, surfaces,
                new FakePluginPackageSourcePicker(null), resources, projectContext: ReadyContext,
                sharedRpc: (_, _, _) => Task.FromResult(JsonSerializer.SerializeToElement(new[] { declared, legacy })), packageCacheRoot: _ => root);
            dispatcher.SetGateway(gateway);
            await dispatcher.DispatchAsync(Request("plugin.catalog.list", "lifecycle-catalog", """{"projectKey":"project-1"}"""));
            var catalog = Assert.IsInstanceOfType<PluginRuntimeSnapshot[]>(reply.Payload);
            var app = catalog.Single(snapshot => snapshot.PluginId == declared.PluginId).Manifest.Actions;
            Assert.AreEqual(PluginSurfacePhases.Background, app.Single(action => action.ActionId == "app").SurfacePhase,
                "Only the declared plugin's manual application action is pre-warmed.");
            Assert.IsNull(app.Single(action => action.ActionId == "headless").SurfacePhase, "Headless modules keep the foreground lifecycle.");
            Assert.IsNull(app.Single(action => action.ActionId == "entry").SurfacePhase, "Legacy surface panels are not pre-warmed.");
            Assert.IsNull(catalog.Single(snapshot => snapshot.PluginId == legacy.PluginId).Manifest.Actions.Single().SurfacePhase,
                "Unknown declarations change nothing.");
            string token = app.Single(action => action.ActionId == "app").SurfaceToken!;
            Assert.IsTrue(surfaces.TryGet(token, out var session));
            Assert.AreEqual(PluginSurfacePhases.Background, session!.Phase);
            Assert.AreEqual("allow-scripts allow-same-origin", session.IframeSandbox, "Pre-warmed frames stay sandboxed without modal dialogs.");

            // Without a token the describe binds foreground sessions only: a pre-warmed surface is never promoted by key.
            const string DescribeContext = """{"contract":"vibetable.command-context.v1","projectKey":"project-1","collection":"orders","selectedKeys":[],"querySnapshot":null,"locale":"zh-CN","theme":"light","density":"comfortable","user":{},"hostVersion":"1.0.0"}""";
            await dispatcher.DispatchAsync(Request("plugin.action.describe", "lifecycle-describe-by-key",
                $$"""{"projectKey":"project-1","pluginId":"com.acme.clean","actionId":"app","context":{{DescribeContext}}}"""));
            Assert.IsTrue(Assert.IsInstanceOfType<PluginRuntimeActionAvailability>(reply.Payload).Available);
            Assert.IsTrue(surfaces.TryGet(token, out session));
            Assert.AreEqual(PluginSurfacePhases.Background, session!.Phase, "A describe without a token never promotes a pre-warmed surface.");

            // A token the Host no longer holds (retired, or issued for another application) is refused: the live session is
            // never promoted in its place, so an older click can never open a session the catalog issued later.
            string retired = surfaces.Open("project-1", declared.PluginId, PluginPackageRevision.Create(@"C:\plugins\clean", declared.PackageHash), "ui/index.html",
                phase: PluginSurfacePhases.Background).SurfaceToken;
            Assert.IsTrue(surfaces.Close(retired));
            foreach (var (id, stale) in new[] { ("lifecycle-describe-retired", retired), ("lifecycle-describe-unknown", "not-a-live-token") })
            {
                await dispatcher.DispatchAsync(Request("plugin.action.describe", id,
                    $$"""{"projectKey":"project-1","pluginId":"com.acme.clean","actionId":"app","context":{{DescribeContext}},"surfaceToken":"{{stale}}"}"""));
                var refused = Assert.IsInstanceOfType<PluginRuntimeActionAvailability>(reply.Payload);
                Assert.IsFalse(refused.Available);
                CollectionAssert.Contains(refused.Reasons.ToArray(), "plugin_surface_unavailable");
            }
            Assert.IsTrue(surfaces.TryGet(token, out session));
            Assert.AreEqual(PluginSurfacePhases.Background, session!.Phase, "A refused token promotes nothing.");

            // The click confirms the session it is about to open: the Host promotes that session and no other.
            await dispatcher.DispatchAsync(Request("plugin.action.describe", "lifecycle-describe",
                $$"""{"projectKey":"project-1","pluginId":"com.acme.clean","actionId":"app","context":{{DescribeContext}},"surfaceToken":"{{token}}"}"""));
            Assert.IsTrue(Assert.IsInstanceOfType<PluginRuntimeActionAvailability>(reply.Payload).Available);
            Assert.IsTrue(surfaces.TryGet(token, out session));
            Assert.AreEqual(PluginSurfacePhases.Foreground, session!.Phase, "Opening the application promotes the pre-warmed surface in place.");
            Assert.AreEqual("orders", session.ActiveCollection);
            await dispatcher.DispatchAsync(Request("plugin.catalog.list", "lifecycle-catalog-foreground", """{"projectKey":"project-1"}"""));
            var projected = Assert.IsInstanceOfType<PluginRuntimeSnapshot[]>(reply.Payload)
                .Single(snapshot => snapshot.PluginId == declared.PluginId).Manifest.Actions.Single(action => action.ActionId == "app");
            Assert.AreEqual(token, projected.SurfaceToken, "Promotion keeps the prepared surface; the user reuses what was pre-warmed.");
            Assert.IsNull(projected.SurfacePhase, "Foreground is implicit for undeclared consumers.");
        }
        finally { Directory.Delete(root, recursive: true); }
    }

    [TestMethod]
    public async Task RendererRecoveryRetiresExistingSurfacesAndKeepsTheSameWorkspaceManualUntilItReopens()
    {
        string root = Path.Combine(Path.GetTempPath(), $"vibetable-renderer-recovery-{Guid.NewGuid():N}");
        try
        {
            Directory.CreateDirectory(root);
            var declared = FakePluginGateway.DefaultSnapshot with
            {
                InstallationId = "recoverable-record",
                Manifest = FakePluginGateway.DefaultSnapshot.Manifest with
                {
                    Schema = "vibetable.plugin-manifest.v2",
                    Compatibility = JsonSerializer.SerializeToElement(new { pluginApi = "3.x", surfaceLifecycle = PluginContractVersions.SurfaceLifecycle }),
                    Actions = [new("app", new Dictionary<string, string>(), new Dictionary<string, string>(), "local",
                        PluginRisk.Read, "manual", [], JsonSerializer.SerializeToElement(new { }), null, null, null, null,
                        "application", "ui/index.html")],
                },
            };
            using (var package = System.IO.Compression.ZipFile.Open(PluginRetainedPackage.PathFor(root, declared.PackageHash)!,
                System.IO.Compression.ZipArchiveMode.Create))
            {
                package.CreateEntry("ui/index.html");
            }
            var reply = new RecordingReplySink();
            var surfaces = new PluginSurfaceSessionManager();
            using var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
            PluginProjectContext current = ReadyContext();
            TaskCompletionSource<JsonElement>? heldRead = null;
            JsonElement Snapshots() => JsonSerializer.SerializeToElement(new[] { declared with { ProjectKey = current.ProjectKey } });
            using var dispatcher = new PluginRequestDispatcher(reply, surfaces, new FakePluginPackageSourcePicker(null), resources,
                projectContext: () => current, sharedRpc: (_, _, _) => heldRead?.Task ?? Task.FromResult(Snapshots()),
                packageCacheRoot: _ => root);

            async Task<PluginRuntimeAction> Catalog(string requestId)
            {
                await dispatcher.DispatchAsync(Request("plugin.catalog.list", requestId, $$"""{"projectKey":"{{current.ProjectKey}}"}"""));
                return Assert.IsInstanceOfType<PluginRuntimeSnapshot[]>(reply.Payload).Single().Manifest.Actions.Single();
            }

            var prepared = await Catalog("before-recovery");
            Assert.AreEqual(PluginSurfacePhases.Background, prepared.SurfacePhase, "A normal launch prepares the application.");
            Assert.IsTrue(resources.MarkSurfaceMounted(prepared.SurfaceToken!));
            heldRead = new(TaskCreationOptions.RunContinuationsAsynchronously);
            Task staleCatalog = dispatcher.DispatchAsync(Request("plugin.catalog.list", "retired-catalog", """{"projectKey":"project-1"}"""));
            dispatcher.RetireRendererSurfacesForRecovery();
            Assert.IsFalse(surfaces.TryGet(prepared.SurfaceToken!, out _), "The stopped renderer's token is revoked before rebuild.");
            heldRead.SetResult(Snapshots());
            heldRead = null;
            await staleCatalog;
            Assert.AreEqual("PLUGIN_REQUEST_CANCELLED", reply.FailureCode);
            Assert.AreEqual(0, surfaces.ActiveSurfaceCount);

            // The replacement renderer's ordinary ready handshake also clears token allocations.
            resources.CloseAllSurfaces();
            var manual = await Catalog("after-recovery");
            Assert.IsNull(manual.SurfacePhase, "The recovered workspace must not automatically rerun plugin code.");
            Assert.IsNotNull(manual.SurfaceToken);
            Assert.AreNotEqual(prepared.SurfaceToken, manual.SurfaceToken);
            Assert.AreEqual(0, surfaces.BackgroundSurfaceCount);
            Assert.AreEqual(manual.SurfaceToken, (await Catalog("realtime-after-recovery")).SurfaceToken);
            Assert.AreEqual(0, surfaces.BackgroundSurfaceCount, "A later background refresh in the same session stays manual.");

            const string DescribeContext = """{"contract":"vibetable.command-context.v1","projectKey":"project-1","collection":"orders","selectedKeys":[],"querySnapshot":null,"locale":"zh-CN","theme":"light","density":"comfortable","user":{},"hostVersion":"1.0.0"}""";
            await dispatcher.DispatchAsync(Request("plugin.action.describe", "explicit-open-after-recovery",
                $$"""{"projectKey":"project-1","pluginId":"com.acme.clean","actionId":"app","context":{{DescribeContext}},"surfaceToken":"{{manual.SurfaceToken}}"}"""));
            Assert.IsTrue(Assert.IsInstanceOfType<PluginRuntimeActionAvailability>(reply.Payload).Available);
            Assert.IsTrue(surfaces.TryGet(manual.SurfaceToken, out var opened));
            Assert.AreEqual("orders", opened!.ActiveCollection);
            Assert.AreEqual(PluginSurfacePhases.Foreground, opened.Phase);
            Assert.IsTrue(resources.CloseSurface(manual.SurfaceToken));
            Assert.IsNull((await Catalog("after-manual-close")).SurfacePhase);

            resources.CloseAllSurfaces();
            var stoppedWorkspace = current;
            current = new PluginProjectContext("project-2", "new-workspace", current.SessionGeneration + 1);
            dispatcher.SetProjectContext(current);
            Assert.AreEqual(PluginSurfacePhases.Background, (await Catalog("another-workspace")).SurfacePhase);

            resources.CloseAllSurfaces();
            current = stoppedWorkspace with { ProjectRevision = "workspace:reopened", SessionGeneration = current.SessionGeneration + 1 };
            dispatcher.SetProjectContext(current);
            Assert.AreEqual(PluginSurfacePhases.Background, (await Catalog("after-workspace-reopen")).SurfacePhase);
        }
        finally { Directory.Delete(root, recursive: true); }
    }

    [TestMethod]
    public async Task SurfaceLifecycleProjectsBackgroundOnlyUpToTheBoundAndKeepsTheRestAsManualEntries()
    {
        string root = Path.Combine(Path.GetTempPath(), $"vibetable-surface-lifecycle-cap-{Guid.NewGuid():N}");
        try
        {
            Directory.CreateDirectory(root);
            PluginRuntimeAction Action(string actionId) => new(actionId, new Dictionary<string, string>(),
                new Dictionary<string, string>(), "local", PluginRisk.Write, "manual", [], JsonSerializer.SerializeToElement(new { }), null, null, null, null,
                "application", "ui/index.html");
            var declared = FakePluginGateway.DefaultSnapshot with
            {
                InstallationId = "declared-record",
                Manifest = FakePluginGateway.DefaultSnapshot.Manifest with
                {
                    Schema = "vibetable.plugin-manifest.v2",
                    Compatibility = JsonSerializer.SerializeToElement(new { pluginApi = "3.x", surfaceLifecycle = PluginContractVersions.SurfaceLifecycle }),
                    Actions = Enumerable.Range(1, PluginSurfaceSessionManager.MaxBackgroundSurfaces + 2).Select(index => Action($"app-{index}")).ToArray(),
                },
            };
            using var package = System.IO.Compression.ZipFile.Open(PluginRetainedPackage.PathFor(root, declared.PackageHash)!, System.IO.Compression.ZipArchiveMode.Create);
            package.CreateEntry("ui/index.html");
            package.CreateEntry("worker.js");
            using var gateway = new FakePluginGateway { CatalogSnapshot = declared };
            var reply = new RecordingReplySink();
            var surfaces = new PluginSurfaceSessionManager();
            var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
            using var dispatcher = new PluginRequestDispatcher(reply, surfaces,
                new FakePluginPackageSourcePicker(null), resources, projectContext: ReadyContext,
                sharedRpc: (_, _, _) => Task.FromResult(JsonSerializer.SerializeToElement(new[] { declared })), packageCacheRoot: _ => root);
            dispatcher.SetGateway(gateway);
            await dispatcher.DispatchAsync(Request("plugin.catalog.list", "lifecycle-cap", """{"projectKey":"project-1"}"""));
            var actions = Assert.IsInstanceOfType<PluginRuntimeSnapshot[]>(reply.Payload).Single().Manifest.Actions;
            var granted = actions.Where(action => action.SurfacePhase == PluginSurfacePhases.Background).ToList();
            Assert.AreEqual(PluginSurfaceSessionManager.MaxBackgroundSurfaces, granted.Count, "Background pre-warming is bounded by the Host.");
            Assert.AreEqual(PluginSurfaceSessionManager.MaxBackgroundSurfaces, surfaces.BackgroundSurfaceCount);
            foreach (var action in actions.Except(granted))
            {
                // The renderer mounts a frame hidden only for a projected background token: these stay manual entries.
                Assert.IsNull(action.SurfacePhase, "Beyond the bound the application projects no background phase.");
                Assert.IsTrue(surfaces.TryGet(action.SurfaceToken!, out var session));
                Assert.AreEqual(PluginSurfacePhases.Foreground, session!.Phase);
            }
        }
        finally { Directory.Delete(root, recursive: true); }
    }

    [TestMethod]
    public async Task DispatchUsesCorrelatedClosedResponseTypeAndNeverGenericRpc()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        var picker = new FakePluginPackageSourcePicker(null);
        using var gateway = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(reply, surfaces, picker, resources,
            projectContext: ReadyContext,
            sharedRpc: (method, _, _) =>
            {
                Assert.AreEqual("plugin.listCatalog", method);
                return Task.FromResult(JsonSerializer.SerializeToElement(new[] { gateway.CatalogSnapshot }));
            });

        await dispatcher.DispatchAsync(Request(
            "plugin.catalog.list",
            "request-1",
            """{"projectKey":"project-1"}"""));

        Assert.AreEqual("plugin.catalog.list", reply.ResponseType);
        Assert.AreEqual("request-1", reply.RequestId);
        Assert.IsInstanceOfType<PluginRuntimeSnapshot[]>(reply.Payload);
        Assert.AreEqual(0, gateway.ListCalls);
        Assert.IsFalse(dispatcher.HasGateway);
        Assert.IsNull(reply.FailureCode);
    }

    [TestMethod]
    public async Task FieldProtectionManagerUsesClosedSidecarMethodsForTheCurrentWorkspace()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        var workspaceId = Guid.Parse("11111111-1111-4111-8111-111111111111");
        var context = new PluginProjectContext($"local:{workspaceId:N}", "workspace-revision", 42);
        var scope = new WorkspaceWireScope
        {
            Scope = "workspace", WorkspaceId = workspaceId, SessionEpoch = 42,
            OperationId = Guid.NewGuid(), Sequence = 1,
        };
        var forwarded = new List<string>();
        using var dispatcher = new PluginRequestDispatcher(reply, surfaces,
            new FakePluginPackageSourcePicker(null), resources, githubSource: null, projectContext: () => context,
            fieldProtectionRpc: (admitted, method, payload, _) =>
            {
                Assert.AreEqual(scope, admitted);
                Assert.AreEqual(context.ProjectKey, payload.GetProperty("projectKey").GetString());
                forwarded.Add(method);
                return Task.FromResult(JsonSerializer.SerializeToElement(Array.Empty<object>()));
            });
        foreach (string operation in new[] { "list", "describe", "enable", "release" })
        {
            string alias = $"plugin.protection.{operation}";
            var request = Request(alias, operation, JsonSerializer.Serialize(new { projectKey = context.ProjectKey }));
            await dispatcher.DispatchAsync(request with { Scope = scope });
            Assert.AreEqual(alias, reply.ResponseType);
            Assert.AreEqual(operation, reply.RequestId);
        }
        var stale = Request("plugin.protection.list", "stale", JsonSerializer.Serialize(new { projectKey = context.ProjectKey }));
        await dispatcher.DispatchAsync(stale with { Scope = scope with { SessionEpoch = 41 } });
        Assert.AreEqual("PLUGIN_TASK_STALE", reply.FailureCode);
        CollectionAssert.AreEqual(
            new[] { "plugin.fieldProtection.list", "plugin.fieldProtection.describe", "plugin.fieldProtection.enable", "plugin.fieldProtection.release" },
            forwarded.ToArray());
    }

    [TestMethod]
    public async Task DispatchForwardsAuditSummaryPageToTheBoundedSharedMethod()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        var picker = new FakePluginPackageSourcePicker(null);
        string? forwarded = null;
        using var dispatcher = new PluginRequestDispatcher(reply, surfaces, picker, resources,
            projectContext: ReadyContext,
            sharedRpc: (method, _, _) =>
            {
                forwarded = method;
                return Task.FromResult(JsonSerializer.SerializeToElement(new
                {
                    events = new object[]
                    {
                        new { eventId = "audit-1", startedAt = "2026-11-07T19:05:58Z", eventType = "install",
                              outcome = "succeeded", runId = (string?)null, packageHash = "sha256:0", durationMs = (int?)0 },
                    },
                    nextCursor = (string?)null,
                }));
            });

        await dispatcher.DispatchAsync(Request(
            "plugin.audit.page",
            "audit-page-1",
            "{\"projectKey\":\"project-1\",\"pluginId\":\"com.acme.clean\",\"cursor\":null}"));

        Assert.AreEqual("plugin.listAuditPage", forwarded);
        Assert.AreEqual("plugin.audit.page", reply.ResponseType);
        Assert.AreEqual("audit-page-1", reply.RequestId);
        Assert.IsNull(reply.FailureCode);
        using var payload = JsonDocument.Parse(JsonSerializer.Serialize(reply.Payload));
        var events = payload.RootElement.GetProperty("events");
        Assert.AreEqual(1, events.GetArrayLength());
        Assert.AreEqual("audit-1", events[0].GetProperty("eventId").GetString());
        Assert.AreEqual(JsonValueKind.Null, payload.RootElement.GetProperty("nextCursor").ValueKind);
    }

    [TestMethod]
    [DataRow(false), DataRow(true)]
    public async Task PackageInspectionWaitsForLazyGatewayButCatalogAndHostTasksDoNotStartIt(bool switchContext)
    {
        var reply = new RecordingReplySink();
        PluginProjectContext context = ReadyContext();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var attached = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        int starts = 0;
        PluginRequestDispatcher dispatcher = null!;
        using (dispatcher = new PluginRequestDispatcher(reply, surfaces,
            new FakePluginPackageSourcePicker("source.vtplugin"), resources, projectContext: () => context,
            sharedRpc: (_, _, _) => Task.FromResult(JsonSerializer.SerializeToElement(new[] { gateway.CatalogSnapshot })),
            ensureGateway: async token =>
            {
                starts++;
                entered.TrySetResult();
                await attached.Task.WaitAsync(token);
                dispatcher.SetGateway(gateway);
            }))
        {
            await dispatcher.DispatchAsync(Request("plugin.catalog.list", "catalog", "{}"));
            await dispatcher.DispatchAsync(Request("plugin.task.get", "task", """{"taskId":"missing"}"""));
            await dispatcher.DispatchAsync(Request("plugin.task.cancel", "cancel", """{"taskId":"missing"}"""));
            Assert.AreEqual(0, starts);
            Task execution = dispatcher.DispatchAsync(Request("plugin.install.inspect", "inspect",
                """{"projectKey":"project-1","projectRevision":"revision-1","sourceLocation":"host-picker"}"""));
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(2));
            Assert.IsFalse(execution.IsCompleted);
            Assert.IsFalse(dispatcher.HasGateway);
            if (switchContext) context = context with { SessionGeneration = 2 };
            attached.SetResult();
            await execution.WaitAsync(TimeSpan.FromSeconds(2));
            Assert.AreEqual(1, starts);
            if (switchContext) Assert.AreEqual("PLUGIN_TASK_STALE", reply.FailureCode);
            else Assert.AreEqual("plugin.install.inspect", reply.ResponseType);
        }
    }

    [TestMethod]
    [DataRow("error")]
    [DataRow("success")]
    [DataRow("invalid-catalog")]
    public async Task SharedReadTerminalAfterSessionRetirementIsNotReplied(string terminal)
    {
        var reply = new RecordingReplySink();
        var traces = new List<string>();
        var (manager, filter, root) = await OpenRetirementSessionAsync();
        try
        {
            PluginProjectContext context = PluginProjectContext.FromSession(manager.Current)!;
            var surfaces = new PluginSurfaceSessionManager();
            var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
            var pending = new TaskCompletionSource<JsonElement>(
                TaskCreationOptions.RunContinuationsAsynchronously);
            using var dispatcher = new PluginRequestDispatcher(
                reply,
                surfaces,
                new FakePluginPackageSourcePicker(null),
                resources,
                githubSource: null,
                diagnosticTrace: traces.Add,
                projectContext: () => context,
                sharedRpc: (_, _, _) => pending.Task,
                sharedReadEmitGate: captured => PluginRequestDispatcher.CaptureSharedReadEmitGate(manager, filter, captured));

            Task reading = dispatcher.DispatchAsync(Request(
                "plugin.catalog.list",
                "catalog-retired",
                $$"""{"projectKey":"{{context.ProjectKey}}"}"""));
            // A regular close publishes Switching/Draining synchronously before
            // its drain, so the emission gate is already retired when the
            // in-flight terminal settles.
            await manager.CloseAsync("retire-shared-read");
            switch (terminal)
            {
                case "error":
                    pending.SetException(new OperationCanceledException());
                    break;
                case "success":
                    pending.SetResult(JsonSerializer.SerializeToElement(
                        Array.Empty<PluginRuntimeSnapshot>()));
                    break;
                default:
                    pending.SetResult(JsonSerializer.SerializeToElement(
                        new { notACatalog = true }));
                    break;
            }
            await reading.WaitAsync(TimeSpan.FromSeconds(2));

            Assert.IsNull(reply.FailureCode);
            Assert.IsNull(reply.ResponseType);
            Assert.IsNull(reply.RequestId);
            Assert.IsTrue(traces.Any(trace =>
                trace.Contains("dropped as retired", StringComparison.Ordinal)));
            // Host-owned task queries are never retired with the session.
            await dispatcher.DispatchAsync(Request(
                "plugin.task.get",
                "task-after-retirement",
                """{"taskId":"missing"}"""));
            Assert.AreEqual("PLUGIN_TASK_NOT_FOUND", reply.FailureCode);
            Assert.AreEqual("task-after-retirement", reply.RequestId);
        }
        finally
        {
            await manager.DisposeAsync();
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public async Task SharedReadCurrentFailureEmitsOriginalCodeOnceThroughGate()
    {
        var reply = new RecordingReplySink();
        var traces = new List<string>();
        var (manager, filter, root) = await OpenRetirementSessionAsync();
        try
        {
            PluginProjectContext context = PluginProjectContext.FromSession(manager.Current)!;
            var surfaces = new PluginSurfaceSessionManager();
            var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
            using var dispatcher = new PluginRequestDispatcher(
                reply,
                surfaces,
                new FakePluginPackageSourcePicker(null),
                resources,
                githubSource: null,
                diagnosticTrace: traces.Add,
                projectContext: () => context,
                sharedRpc: (_, _, _) => Task.FromException<JsonElement>(
                    new OperationCanceledException()),
                sharedReadEmitGate: captured => PluginRequestDispatcher.CaptureSharedReadEmitGate(manager, filter, captured));

            await dispatcher.DispatchAsync(Request(
                "plugin.catalog.list",
                "catalog-current-gate",
                $$"""{"projectKey":"{{context.ProjectKey}}"}"""));

            Assert.AreEqual("PLUGIN_OPERATION_FAILED", reply.FailureCode);
            Assert.AreEqual("catalog-current-gate", reply.RequestId);
            CollectionAssert.AreEqual(
                new[]
                {
                    "Plugin request failed; type=plugin.catalog.list; " +
                    "exception=OperationCanceledException",
                },
                traces);
        }
        finally
        {
            await manager.DisposeAsync();
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public async Task UnguardedSharedReadKeepsStaleFailureAfterContextChange()
    {
        var reply = new RecordingReplySink();
        PluginProjectContext context = ReadyContext();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        var pending = new TaskCompletionSource<JsonElement>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(null),
            resources,
            projectContext: () => context,
            sharedRpc: (_, _, _) => pending.Task);

        Task reading = dispatcher.DispatchAsync(Request(
            "plugin.catalog.list",
            "catalog-stale-unguarded",
            """{"projectKey":"project-1"}"""));
        context = context with { SessionGeneration = 2 };
        pending.SetResult(JsonSerializer.SerializeToElement(
            new[] { FakePluginGateway.DefaultSnapshot }));
        await reading.WaitAsync(TimeSpan.FromSeconds(2));

        Assert.AreEqual("PLUGIN_TASK_STALE", reply.FailureCode);
        Assert.AreNotEqual("plugin.catalog.list", reply.ResponseType);
    }

    [TestMethod]
    public async Task UnguardedSharedReadCurrentInvalidCatalogKeepsBadPayload()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(null),
            resources,
            projectContext: ReadyContext,
            sharedRpc: (_, _, _) => Task.FromResult(
                JsonSerializer.SerializeToElement(new { notACatalog = true })));

        await dispatcher.DispatchAsync(Request(
            "plugin.catalog.list",
            "catalog-unguarded-json",
            """{"projectKey":"project-1"}"""));

        Assert.AreEqual("BAD_PAYLOAD", reply.FailureCode);
        Assert.AreEqual("catalog-unguarded-json", reply.RequestId);
    }

    /// <summary>
    /// Opens a real manager-backed session so the production emission gate —
    /// TryUseCurrentSession under the publication lock — decides every guarded
    /// terminal, mirroring the MainWindow wiring.
    /// </summary>
    internal static async Task<(WorkspaceSessionManager Manager, WorkspaceSessionEnvelopeFilter Filter, string Root)>
        OpenRetirementSessionAsync(IWorkspaceProtectionHook? protection = null)
    {
        string root = Path.Combine(
            Path.GetTempPath(),
            $"vibetable-plugin-retirement-{Guid.NewGuid():N}");
        Directory.CreateDirectory(root);
        var registry = new WorkspaceRegistry(root);
        string workspaceRoot = Path.Combine(root, "workspace");
        WorkspaceLayoutResult layout = WorkspaceLayout.Create(
            workspaceRoot,
            "Retirement Gate",
            WorkspaceStorageMode.Direct,
            WorkspaceEncryptionMode.Convenient);
        Guid workspaceId = layout.Manifest.WorkspaceId;
        registry.Register(new WorkspaceRegistryEntryV2
        {
            ContractVersion = WorkspaceV2Json.ContractVersion,
            WorkspaceId = workspaceId,
            DisplayName = layout.Manifest.DisplayName,
            SelectedRoot = workspaceRoot,
            ActivityRoot = null,
            StorageKind = WorkspaceStorageKind.Fixed,
            CoordinationStrength = WorkspaceCoordinationStrength.Strong,
            LastOpenedAt = null,
            LastKnownHealth = WorkspaceHealth.Healthy,
            LastSnapshotAt = null,
            LastSyncAt = null,
            PendingSync = false,
        });
        var manager = new WorkspaceSessionManager(
            registry,
            new GateRuntimeFactory(),
            protection);
        // Mirror the MainWindow bootstrap wiring: the real envelope filter is
        // the manager's request-drain hook, so capture/drain/resume behave
        // exactly as in production.
        var filter = new WorkspaceSessionEnvelopeFilter(manager);
        manager.SetRequestDrainHook(filter);
        _ = await manager.OpenAsync(workspaceId, WorkspaceOpenMode.Writable);
        Assert.AreEqual(WorkspaceSessionPhase.Idle, manager.Current.Phase);
        return (manager, filter, root);
    }

    internal sealed class FailingProtectionHook : IWorkspaceProtectionHook
    {
        public Task ProtectAsync(
            Guid workspaceId,
            ulong sessionEpoch,
            string reason,
            CancellationToken cancellationToken)
            => throw new InvalidOperationException("injected protection failure");
    }

    private sealed class GateRuntimeFactory : IWorkspaceRuntimeFactory
    {
        public IWorkspaceRuntime Create(
            WorkspaceRegistryEntryV2 workspace,
            ulong sessionEpoch)
            => new Runtime(workspace.WorkspaceId, sessionEpoch);

        private sealed class Runtime(Guid workspaceId, ulong sessionEpoch) : IWorkspaceRuntime
        {
            public Guid WorkspaceId { get; } = workspaceId;
            public ulong SessionEpoch { get; } = sessionEpoch;
            public Task StartAsync(
                WorkspaceOpenMode mode,
                WorkspaceActivationBudget budget) => Task.CompletedTask;
            public Task VerifyAsync(WorkspaceActivationBudget budget) => Task.CompletedTask;
            public Task DrainAsync(CancellationToken cancellationToken) => Task.CompletedTask;
            public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
            public ValueTask DisposeAsync() => ValueTask.CompletedTask;
        }
    }

    [TestMethod]
    public async Task SharedReadFailureInCurrentScopeStillReportsTheOriginalFailureCode()
    {
        var reply = new RecordingReplySink();
        var traces = new List<string>();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(null),
            resources,
            githubSource: null,
            diagnosticTrace: traces.Add,
            projectContext: ReadyContext,
            sharedRpc: (_, _, _) => Task.FromException<JsonElement>(
                new OperationCanceledException()));
        dispatcher.SetProjectContext(ReadyContext());

        await dispatcher.DispatchAsync(Request(
            "plugin.catalog.list",
            "catalog-current-oce",
            """{"projectKey":"project-1"}"""));

        Assert.AreEqual("PLUGIN_OPERATION_FAILED", reply.FailureCode);
        Assert.AreEqual("catalog-current-oce", reply.RequestId);
        CollectionAssert.AreEqual(
            new[]
            {
                "Plugin request failed; type=plugin.catalog.list; " +
                "exception=OperationCanceledException",
            },
            traces);
    }

    [TestMethod]
    public async Task SharedLifecycleWriteKeepsItsStaleFailureAfterContextRotation()
    {
        var reply = new RecordingReplySink();
        PluginProjectContext context = ReadyContext();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        var pending = new TaskCompletionSource<PluginRuntimeSnapshot>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        using var gateway = new FakePluginGateway { PendingSetEnabled = pending };
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(null),
            resources,
            githubSource: null,
            projectContext: () => context,
            sharedRpc: (_, _, _) => throw new InvalidOperationException("Lifecycle execution bypassed the Worker gate."));
        dispatcher.SetGateway(gateway);
        dispatcher.SetProjectContext(ReadyContext());

        Task writing = dispatcher.DispatchAsync(Request(
            "plugin.lifecycle.setEnabled",
            "set-enabled-stale",
            """{"projectKey":"project-1","pluginId":"com.acme.clean","enabled":true,"installationId":"record-clean","expectedRevision":1}"""));
        context = context with { SessionGeneration = 2 };
        dispatcher.SetProjectContext(context);
        pending.SetResult(FakePluginGateway.DefaultSnapshot);
        await writing.WaitAsync(TimeSpan.FromSeconds(2));

        Assert.AreEqual("PLUGIN_TASK_STALE", reply.FailureCode);
    }

    [TestMethod]
    public async Task UnexpectedCommitFailureWritesContentFreeScenarioDiagnostic()
    {
        var reply = new RecordingReplySink();
        var traces = new List<string>();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway
        {
            CommitFailure = new InvalidOperationException("native path must not escape"),
        };
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(@"C:\trusted\clean.vtplugin"),
            resources,
            githubSource: null,
            diagnosticTrace: traces.Add,
            projectContext: ReadyContext);
        dispatcher.SetGateway(gateway);

        await dispatcher.DispatchAsync(Request(
            "plugin.install.inspect",
            "inspect-before-failure",
            """{"projectKey":"forged","projectRevision":"forged","sourceLocation":"host-picker"}"""));
        string planId = ((PluginRuntimeInstallPlan)reply.Payload!).PlanId;

        await dispatcher.DispatchAsync(Request(
            "plugin.install.commit",
            "commit-failed",
            $$"""{"planId":"{{planId}}","projectRevision":"r1"}"""));

        Assert.AreEqual("PLUGIN_OPERATION_FAILED", reply.FailureCode);
        CollectionAssert.AreEqual(
            new[]
            {
                "Plugin request failed; type=plugin.install.commit; " +
                "exception=InvalidOperationException",
            },
            traces);
        Assert.IsFalse(traces[0].Contains("native path", StringComparison.Ordinal));
    }

    [TestMethod]
    public async Task SurfaceEventStaysLocalAndClosingEventRevokesToken()
    {
        const string hash =
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        var surface = surfaces.Open(
            PluginPackageRevision.Create(@"C:\plugins\clean", hash),
            "ui/index.html");
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(null),
            resources);

        await dispatcher.DispatchAsync(Request(
            "plugin.surface.event",
            "request-close",
            JsonSerializer.Serialize(new
            {
                contract = PluginContractVersions.Surface,
                surfaceToken = surface.SurfaceToken,
                @event = PluginSurfaceEvents.Close,
                payload = new { },
            })));

        Assert.AreEqual("plugin.surface.event", reply.ResponseType);
        Assert.AreEqual("request-close", reply.RequestId);
        Assert.IsFalse(surfaces.IsActive(surface.SurfaceToken));
        Assert.IsFalse(dispatcher.HasGateway);
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task RetiredSurfaceCloseAcknowledgesBothDestroyOrdersWithoutReplayingEvents(bool nativeFirst)
    {
        const string hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        using var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        var revision = PluginPackageRevision.Create(@"C:\plugins\clean", hash);
        resources.RegisterInstalled("workspace-a", "same-plugin", revision);
        resources.RegisterInstalled("workspace-b", "same-plugin", revision);
        var old = resources.OpenSurface("workspace-a", "same-plugin", "ui/index.html");
        var replacement = resources.OpenSurface("workspace-b", "same-plugin", "ui/index.html");
        using var dispatcher = new PluginRequestDispatcher(reply, surfaces,
            new FakePluginPackageSourcePicker(null), resources);
        int events = 0, cleanups = 0;
        dispatcher.SurfaceEventReceived += _ => events++;
        surfaces.Closed += _ => cleanups++;
        var close = new RoutedWebRequest("plugin.surface.event", null, JsonSerializer.SerializeToElement(new
        {
            contract = PluginContractVersions.Surface, surfaceToken = old.SurfaceToken,
            @event = PluginSurfaceEvents.Close, payload = new { status = "succeeded" },
        }), string.Empty);

        if (nativeFirst) resources.CloseSurface(old.SurfaceToken);
        await dispatcher.DispatchAsync(close);
        resources.CloseSurface(old.SurfaceToken);
        await dispatcher.DispatchAsync(close);

        Assert.IsNull(reply.FailureCode);
        Assert.AreEqual(2, reply.NotificationCount);
        Assert.AreEqual("plugin.surface.event", reply.NotificationType);
        Assert.AreEqual(new PluginSurfaceAcceptance(true), reply.NotificationPayload);
        Assert.AreEqual(nativeFirst ? 0 : 1, events, "Retired close cannot replay task/finish events.");
        Assert.AreEqual(1, cleanups);
        Assert.IsFalse(surfaces.IsActive(old.SurfaceToken));
        Assert.IsTrue(surfaces.IsActive(replacement.SurfaceToken));
        Assert.AreEqual(replacement.SurfaceToken,
            resources.OpenSurface("workspace-b", "same-plugin", "ui/index.html").SurfaceToken);
    }

    [TestMethod]
    [DataRow("ready")]
    [DataRow("action")]
    [DataRow("unknown")]
    [DataRow("contract")]
    public async Task RetiredSurfaceCloseCannotAuthorizeOtherEventsOrUnknownTokens(string rejected)
    {
        const string hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        using var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        var revision = PluginPackageRevision.Create(@"C:\plugins\clean", hash);
        var old = surfaces.Open("workspace-a", "same-plugin", revision, "ui/index.html");
        var replacement = surfaces.Open("workspace-b", "same-plugin", revision, "ui/index.html");
        using var dispatcher = new PluginRequestDispatcher(reply, surfaces,
            new FakePluginPackageSourcePicker(null), resources);
        int events = 0;
        dispatcher.SurfaceEventReceived += _ => events++;
        resources.CloseSurface(old.SurfaceToken);
        await dispatcher.DispatchAsync(new RoutedWebRequest("plugin.surface.event", null,
            JsonSerializer.SerializeToElement(new
            {
                contract = rejected == "contract" ? "vibetable.plugin-surface.v0" : PluginContractVersions.Surface,
                surfaceToken = rejected == "unknown" ? new string('f', 64) : old.SurfaceToken,
                @event = rejected is "ready" or "action" ? rejected : PluginSurfaceEvents.Close,
                payload = new { status = "succeeded" },
            }), string.Empty));

        Assert.AreEqual("PLUGIN_SURFACE_TOKEN_INVALID", reply.FailureCode);
        Assert.AreEqual(0, reply.NotificationCount);
        Assert.AreEqual(0, events);
        Assert.IsFalse(surfaces.IsActive(old.SurfaceToken));
        Assert.IsTrue(surfaces.IsActive(replacement.SurfaceToken));
    }

    [TestMethod]
    public async Task InspectInstallResolvesHostPickerWithoutReturningNativePathToWeb()
    {
        const string nativePath = @"C:\trusted\clean.vtplugin";
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(nativePath),
            resources,
            projectContext: ReadyContext);
        dispatcher.SetGateway(gateway);

        await dispatcher.DispatchAsync(Request(
            "plugin.install.inspect",
            "inspect-1",
            """{"projectKey":"project-1","projectRevision":"r1","sourceLocation":"host-picker"}"""));

        Assert.AreEqual(nativePath, gateway.InspectRequest?.SourceLocation);
        Assert.AreEqual("project-1", gateway.InspectRequest?.ProjectKey);
        Assert.AreEqual("1", gateway.InspectRequest?.ProjectRevision);
        var plan = (PluginRuntimeInstallPlan)reply.Payload!;
        // The host generated the plan identity and the backend echoed it.
        StringAssert.StartsWith(gateway.InspectRequest?.PlanId, "plugin-plan-");
        Assert.AreEqual(gateway.InspectRequest?.PlanId, plan.PlanId);
        Assert.AreEqual(PluginRequestDispatcher.HostManagedSource, plan.SourceLocation);
        Assert.IsFalse(JsonSerializer.Serialize(reply.Payload).Contains(nativePath, StringComparison.OrdinalIgnoreCase));
    }

    [TestMethod]
    public async Task InspectRejectsAForeignPlanIdentityEchoBeforeAdmission()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        gateway.EchoOverridePlanIds.Enqueue("plan-forged");
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(@"C:\trusted\clean.vtplugin"),
            resources,
            projectContext: ReadyContext);
        dispatcher.SetGateway(gateway);

        await dispatcher.DispatchAsync(Request(
            "plugin.install.inspect",
            "inspect-forged-echo",
            """{"projectKey":"project-1","projectRevision":"1","sourceLocation":"host-picker"}"""));

        Assert.AreEqual("PLUGIN_INSTALL_PLAN_STALE", reply.FailureCode);
        // The forged identity is never admitted: its commit is unknown.
        await dispatcher.DispatchAsync(Request(
            "plugin.install.commit",
            "commit-forged-echo",
            """{"planId":"plan-forged","projectRevision":"1"}"""));
        Assert.AreEqual("PLUGIN_INSTALL_PLAN_STALE", reply.FailureCode);
        Assert.IsNull(gateway.CommitRequest);
    }

    [TestMethod]
    public async Task CommitRejectsAPlanFromAnOldAuthoritativeSessionBeforeGateway()
    {
        PluginProjectContext context = ReadyContext();
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(@"C:\trusted\clean.vtplugin"),
            resources,
            projectContext: () => context);
        dispatcher.SetGateway(gateway);

        await dispatcher.DispatchAsync(Request(
            "plugin.install.inspect",
            "inspect-old-session",
            """{"projectKey":"forged","projectRevision":"forged","sourceLocation":"host-picker"}"""));
        string stalePlanId = ((PluginRuntimeInstallPlan)reply.Payload!).PlanId;
        context = context with { ProjectRevision = "2", SessionGeneration = 2 };
        dispatcher.SetProjectContext(context);
        await dispatcher.DispatchAsync(Request(
            "plugin.install.commit",
            "commit-old-session",
            $$"""{"planId":"{{stalePlanId}}","projectRevision":"1"}"""));

        Assert.AreEqual("PLUGIN_INSTALL_PLAN_STALE", reply.FailureCode);
        Assert.IsNull(gateway.CommitRequest);
    }

    [TestMethod]
    public async Task ExplicitCancelDisposesTheDownloadedLeaseWithoutAnyBackendRoundTrip()
    {
        string downloadedPath = Path.Combine(
            Path.GetTempPath(),
            $"vibetable-cancel-no-backend-{Guid.NewGuid():N}.vtplugin");
        File.WriteAllText(downloadedPath, "downloaded");
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(null),
            resources,
            githubSource: new FakeGitHubPluginPackageSource(downloadedPath),
            projectContext: ReadyContext);
        dispatcher.SetGateway(gateway);
        await dispatcher.DispatchAsync(Request(
            "plugin.install.github.inspect",
            "inspect-cancel-no-backend",
            """{"projectKey":"project-1","projectRevision":"1","repository":"owner/repo"}"""));
        string cancelledPlanId = ((PluginRuntimeInstallPlan)reply.Payload!).PlanId;

        await dispatcher.DispatchAsync(Request(
            "plugin.install.cancel",
            "cancel-no-backend",
            $$"""{"planId":"{{cancelledPlanId}}"}"""));

        // The host lease registry is the sole cancel authority: the download
        // lease is taken and disposed locally, Python is never contacted.
        Assert.AreEqual(new PluginInstallCancelResult(true), reply.Payload);
        Assert.IsNull(reply.FailureCode);
        Assert.IsFalse(File.Exists(downloadedPath));
    }

    [TestMethod]
    public async Task CancellingAnUnknownPlanNeverReachesTheBackend()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(null),
            resources,
            projectContext: ReadyContext);
        dispatcher.SetGateway(gateway);

        await dispatcher.DispatchAsync(Request(
            "plugin.install.cancel",
            "cancel-unknown",
            """{"planId":"plan-ghost"}"""));

        Assert.AreEqual(new PluginInstallCancelResult(false), reply.Payload);
        Assert.IsNull(reply.FailureCode);
    }

    [TestMethod]
    public async Task ColdStateUnknownPlanCancelNeverStartsTheBackend()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        int starts = 0;
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(null),
            resources,
            projectContext: ReadyContext,
            ensureGateway: _ =>
            {
                starts++;
                return Task.CompletedTask;
            });

        await dispatcher.DispatchAsync(Request(
            "plugin.install.cancel",
            "cancel-cold",
            """{"planId":"plan-cold"}"""));

        // Cancel is host-owned: with no client ever started, an unknown plan
        // is answered locally without waking the backend.
        Assert.AreEqual(new PluginInstallCancelResult(false), reply.Payload);
        Assert.IsNull(reply.FailureCode);
        Assert.AreEqual(0, starts);
        Assert.IsFalse(dispatcher.HasGateway);
    }

    [TestMethod]
    public async Task GatewayTerminationRetiresInstallPlansWhileKeepingTheGoEpochAlive()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        using var replacement = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(@"C:\trusted\clean.vtplugin"),
            resources,
            projectContext: ReadyContext);
        dispatcher.SetGateway(gateway);
        await dispatcher.DispatchAsync(Request(
            "plugin.install.inspect",
            "inspect-before-termination",
            """{"projectKey":"project-1","projectRevision":"1","sourceLocation":"host-picker"}"""));
        string terminatedPlanId = ((PluginRuntimeInstallPlan)reply.Payload!).PlanId;

        // A dead Python client retires its plan bindings immediately even
        // though the shared Go epoch stays alive.
        gateway.RaiseTerminated();
        await dispatcher.DispatchAsync(Request(
            "plugin.install.commit",
            "commit-after-termination",
            $$"""{"planId":"{{terminatedPlanId}}","projectRevision":"1"}"""));

        Assert.AreEqual("PLUGIN_INSTALL_PLAN_STALE", reply.FailureCode);
        Assert.IsNull(gateway.CommitRequest);

        // Same Go epoch: a restarted client is rebound without any authority
        // transition and fresh plans are admitted again.
        dispatcher.SetGatewayAfterAuthorityTransition(replacement, ReadyContext());
        await dispatcher.DispatchAsync(Request(
            "plugin.install.inspect",
            "inspect-after-termination",
            """{"projectKey":"project-1","projectRevision":"1","sourceLocation":"host-picker"}"""));

        Assert.AreEqual("plugin.install.inspect", reply.ResponseType);
    }

    [TestMethod]
    public async Task CommitResultArrivingAfterGatewayTerminationIsNotProjected()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        var pendingCommit = new TaskCompletionSource<PluginRuntimeSnapshot>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        using var gateway = new FakePluginGateway { PendingCommit = pendingCommit };
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(@"C:\trusted\clean.vtplugin"),
            resources,
            projectContext: ReadyContext);
        dispatcher.SetGateway(gateway);
        await dispatcher.DispatchAsync(Request(
            "plugin.install.inspect",
            "inspect-late-commit",
            """{"projectKey":"project-1","projectRevision":"1","sourceLocation":"host-picker"}"""));
        string latePlanId = ((PluginRuntimeInstallPlan)reply.Payload!).PlanId;

        Task committing = dispatcher.DispatchAsync(Request(
            "plugin.install.commit",
            "commit-late-result",
            $$"""{"planId":"{{latePlanId}}","projectRevision":"1"}"""));
        await gateway.CommitStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));
        gateway.RaiseTerminated();
        pendingCommit.SetResult(FakePluginGateway.DefaultSnapshot);
        await committing.WaitAsync(TimeSpan.FromSeconds(2));

        Assert.AreEqual("PLUGIN_INSTALL_PLAN_STALE", reply.FailureCode);
        Assert.AreNotEqual("plugin.install.commit", reply.ResponseType);
    }

    [TestMethod]
    public async Task TransitionCancelsActiveCommitAndSuppressesItsSuccessProjection()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        PluginProjectContext context = ReadyContext();
        var pendingCommit = new TaskCompletionSource<PluginRuntimeSnapshot>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        using var gateway = new FakePluginGateway { PendingCommit = pendingCommit };
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(@"C:\trusted\clean.vtplugin"),
            resources,
            projectContext: () => context);
        dispatcher.SetGateway(gateway);
        await dispatcher.DispatchAsync(Request(
            "plugin.install.inspect",
            "inspect-active-commit",
            """{"projectKey":"project-1","projectRevision":"1","sourceLocation":"host-picker"}"""));
        string activePlanId = ((PluginRuntimeInstallPlan)reply.Payload!).PlanId;

        Task committing = dispatcher.DispatchAsync(Request(
            "plugin.install.commit",
            "commit-active",
            $$"""{"planId":"{{activePlanId}}","projectRevision":"1"}"""));
        await gateway.CommitStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));
        context = context with { SessionGeneration = 2 };
        dispatcher.SetProjectContext(context);
        Assert.IsTrue(gateway.CommitToken.IsCancellationRequested);
        await committing.WaitAsync(TimeSpan.FromSeconds(2));

        Assert.AreEqual("PLUGIN_INSTALL_PLAN_STALE", reply.FailureCode);
        Assert.AreNotEqual("plugin.install.commit", reply.ResponseType);
    }

    [TestMethod]
    public async Task SuccessfulCommitProjectsTheLeasedFullPlanOnce()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(@"C:\trusted\clean.vtplugin"),
            resources,
            projectContext: ReadyContext);
        dispatcher.SetGateway(gateway);
        await dispatcher.DispatchAsync(Request(
            "plugin.install.inspect",
            "inspect-successful-commit",
            """{"projectKey":"project-1","projectRevision":"1","sourceLocation":"host-picker"}"""));
        string successPlanId = ((PluginRuntimeInstallPlan)reply.Payload!).PlanId;

        await dispatcher.DispatchAsync(Request(
            "plugin.install.commit",
            "commit-successful",
            $$"""{"planId":"{{successPlanId}}","projectRevision":"1"}"""));

        Assert.AreEqual("plugin.install.commit", reply.ResponseType);
        Assert.IsNull(reply.FailureCode);
        // The execution payload is the full plan from the consumed lease, not
        // the renderer's plan-id-only commit DTO.
        Assert.IsNotNull(gateway.CommitRequest);
        Assert.AreEqual(successPlanId, gateway.CommitRequest!.Plan.PlanId);
        Assert.AreEqual("project-1", gateway.CommitRequest.Plan.ProjectKey);
        Assert.AreEqual("com.acme.clean", gateway.CommitRequest.Plan.Manifest.PluginId);
        Assert.AreEqual("package.vtplugin", gateway.CommitRequest.Plan.SourceLocation);
        Assert.AreEqual("1", gateway.CommitRequest.ProjectRevision);
    }

    [TestMethod]
    public async Task TransitionCancelsIgnoredTokenUpgradeAndCleansPlanExactlyOnce()
    {
        PluginProjectContext context = ReadyContext();
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        var pendingUpgrade = new TaskCompletionSource<PluginRuntimeSnapshot>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        using var gateway = new FakePluginGateway { PendingUpgrade = pendingUpgrade };
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(@"C:\trusted\clean.vtplugin"),
            resources,
            projectContext: () => context,
            sharedRpc: (_, _, _) => Task.FromResult(JsonSerializer.SerializeToElement(new[] { gateway.CatalogSnapshot })));
        dispatcher.SetGateway(gateway);
        await dispatcher.DispatchAsync(Request(
            "plugin.install.inspect",
            "inspect-upgrade-transition",
            """{"projectKey":"project-1","projectRevision":"1","sourceLocation":"host-picker"}"""));
        string upgradeTransitionPlanId = ((PluginRuntimeInstallPlan)reply.Payload!).PlanId;

        Task upgrading = dispatcher.DispatchAsync(Request(
            "plugin.lifecycle.upgrade",
            "upgrade-transition",
            $$"""{"projectKey":"project-1","pluginId":"com.acme.clean","planId":"{{upgradeTransitionPlanId}}","projectRevision":"1"}"""));
        await gateway.UpgradeStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));
        context = context with { SessionGeneration = 2 };
        dispatcher.SetProjectContext(context);
        await upgrading.WaitAsync(TimeSpan.FromSeconds(2));

        Assert.IsTrue(gateway.UpgradeToken.IsCancellationRequested);
        Assert.AreEqual("PLUGIN_INSTALL_PLAN_STALE", reply.FailureCode);
    }

    [TestMethod]
    public async Task SameProjectAndRevisionInANewSessionReleasesAcceptedPlanAndDeletesPackage()
    {
        string downloadedPath = Path.Combine(
            Path.GetTempPath(), $"vibetable-new-session-{Guid.NewGuid():N}.vtplugin");
        File.WriteAllText(downloadedPath, "downloaded");
        PluginProjectContext context = ReadyContext();
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(null),
            resources,
            githubSource: new FakeGitHubPluginPackageSource(downloadedPath),
            projectContext: () => context);
        dispatcher.SetGateway(gateway);
        await dispatcher.DispatchAsync(Request(
            "plugin.install.github.inspect",
            "inspect-old-generation",
            """{"projectKey":"project-1","projectRevision":"1","repository":"owner/repo"}"""));

        // The transition invalidates the accepted plan and deletes its
        // download locally; the dead plan cannot be committed again.
        context = context with { SessionGeneration = 2 };
        dispatcher.SetProjectContext(context);
        string retiredPlanId = ((PluginRuntimeInstallPlan)reply.Payload!).PlanId;
        await dispatcher.DispatchAsync(Request(
            "plugin.install.commit",
            "commit-retired-plan",
            $$"""{"planId":"{{retiredPlanId}}","projectRevision":"1"}"""));

        Assert.AreEqual("PLUGIN_INSTALL_PLAN_STALE", reply.FailureCode);
        Assert.IsNull(gateway.CommitRequest);
        Assert.IsFalse(File.Exists(downloadedPath));
    }

    [TestMethod]
    public async Task UpgradePluginMismatchConsumesPlanBeforeGatewayUpgrade()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(@"C:\trusted\clean.vtplugin"),
            resources,
            projectContext: ReadyContext);
        dispatcher.SetGateway(gateway);
        await dispatcher.DispatchAsync(Request(
            "plugin.install.inspect",
            "inspect-upgrade-mismatch",
            """{"projectKey":"project-1","projectRevision":"1","sourceLocation":"host-picker"}"""));
        string mismatchPlanId = ((PluginRuntimeInstallPlan)reply.Payload!).PlanId;

        await dispatcher.DispatchAsync(Request(
            "plugin.lifecycle.upgrade",
            "upgrade-mismatch",
            $$"""{"projectKey":"project-1","pluginId":"com.acme.other","planId":"{{mismatchPlanId}}","projectRevision":"1"}"""));

        Assert.AreEqual("PLUGIN_INSTALL_PLAN_STALE", reply.FailureCode);
        Assert.IsNull(gateway.UpgradeRequest);
    }

    [TestMethod]
    [DataRow("context")]
    [DataRow("gateway")]
    [DataRow("dispose")]
    public async Task AdmissionRaceTransfersPlanAndPackageOwnershipExactlyOnce(string transition)
    {
        string downloadedPath = Path.Combine(
            Path.GetTempPath(), $"vibetable-admit-race-{Guid.NewGuid():N}.vtplugin");
        File.WriteAllText(downloadedPath, "downloaded");
        var package = new DownloadedPluginPackage(
            downloadedPath, "owner/repo", "v1", "plugin.vtplugin", new string('a', 64));
        using var oldGateway = new FakePluginGateway();
        using var newGateway = new FakePluginGateway();
        using var authority = new ProductAuthorityEpoch();
        var registry = new HostInstallPlanLeaseRegistry(authority);
        PluginProjectContext context = ReadyContext();
        registry.SetGateway(oldGateway, context);
        HostInstallPlanBinding binding = registry.Capture()!;
        PluginRuntimeInstallPlan plan = FakePluginGateway.InstallPlan("plan-race", "project-1", "1");
        using var barrier = new Barrier(2);

        Task<bool> admit = Task.Run(() =>
        {
            barrier.SignalAndWait();
            return registry.TryAdmit(binding, plan, package, out _);
        });
        Task<IReadOnlyList<HostInstallPlanLease>> invalidate = Task.Run(() =>
        {
            barrier.SignalAndWait();
            return transition switch
            {
                "context" => registry.SetContext(context with { SessionGeneration = 2 }),
                "gateway" => registry.SetGateway(newGateway, context),
                _ => registry.ClearGateway(oldGateway),
            };
        });
        await Task.WhenAll(admit, invalidate);

        HostInstallPlanLease owned = admit.Result
            ? AssertSingle(invalidate.Result)
            : new HostInstallPlanLease(plan, binding, package);
        owned.Package?.Dispose();

        Assert.IsFalse(File.Exists(downloadedPath));
        Assert.IsFalse(registry.TryTake("plan-race", out _));
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task RetirementAfterCommitLeasePreventsOldGatewayEntry(bool retireGateway)
    {
        using var authority = new ProductAuthorityEpoch();
        PluginProjectContext context = ReadyContext();
        authority.Transition(context);
        using var gateway = new FakePluginGateway();
        var registry = new HostInstallPlanLeaseRegistry(authority);
        registry.SetGatewayAfterAuthorityTransition(gateway, context);
        HostInstallPlanBinding binding = registry.Capture()!;
        Assert.IsTrue(registry.TryAdmit(
            binding,
            FakePluginGateway.InstallPlan("plan-commit-race", "project-1", "1"),
            null,
            out _));
        Assert.IsTrue(registry.TryBeginOperation(
            "plan-commit-race",
            null,
            out HostInstallPlanOperation? operation,
            out _));
        await using HostInstallPlanOperation owned = operation!;
        if (retireGateway)
        {
            registry.RetireGateway(gateway);
            Assert.IsTrue(authority.IsCurrent(binding.Authority));
        }
        else
        {
            authority.Transition(context with { SessionGeneration = 2 });
        }

        bool started = registry.TryStartOperation(
            owned,
            token => gateway.CommitInstallAsync(
                new PluginCommitInstallExecutionParams(
                    "project-1",
                    FakePluginGateway.InstallPlan("plan-commit-race", "project-1", "1"),
                    "1"),
                token),
            out Task<PluginRuntimeSnapshot>? pending);

        Assert.IsFalse(started);
        Assert.IsNull(pending);
        Assert.IsNull(gateway.CommitRequest);
        await owned.DisposeAsync();
    }

    [TestMethod]
    public async Task DisposingAnUnstartedOperationReleasesPackageAndAuthorityLease()
    {
        string packagePath = Path.Combine(
            Path.GetTempPath(), $"vibetable-cleanup-budget-{Guid.NewGuid():N}.vtplugin");
        File.WriteAllText(packagePath, "downloaded");
        var package = new DownloadedPluginPackage(
            packagePath, "owner/repo", "v1", "plugin.vtplugin", new string('a', 64));
        using var authority = new ProductAuthorityEpoch();
        PluginProjectContext context = ReadyContext();
        authority.Transition(context);
        using var gateway = new FakePluginGateway();
        var registry = new HostInstallPlanLeaseRegistry(authority);
        registry.SetGatewayAfterAuthorityTransition(gateway, context);
        HostInstallPlanBinding binding = registry.Capture()!;
        Assert.IsTrue(registry.TryAdmit(
            binding,
            FakePluginGateway.InstallPlan("plan-budget", "project-1", "1"),
            package,
            out _));
        Assert.IsTrue(registry.TryBeginOperation(
            "plan-budget", null, out HostInstallPlanOperation? operation, out _));

        await operation!.DisposeAsync();

        // Disposal is purely local: the package lease is released and the
        // authority operation is returned without any backend round trip.
        Assert.IsFalse(File.Exists(packagePath));
        Assert.IsFalse(registry.TryTake("plan-budget", out _));
    }

    [TestMethod]
    public async Task StaleInspectionDeletesPackageWithoutRemoteCancellation()
    {
        string packagePath = Path.Combine(
            Path.GetTempPath(), $"vibetable-stale-budget-{Guid.NewGuid():N}.vtplugin");
        File.WriteAllText(packagePath, "downloaded");
        PluginProjectContext context = ReadyContext();
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        var pendingInspection = new TaskCompletionSource<PluginRuntimeInstallPlan>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        using var oldGateway = new FakePluginGateway();
        oldGateway.PendingInspections.Enqueue(pendingInspection);
        using var newGateway = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(null),
            resources,
            githubSource: new FakeGitHubPluginPackageSource(packagePath),
            projectContext: () => context);
        dispatcher.SetGateway(oldGateway);

        Task inspection = dispatcher.DispatchAsync(Request(
            "plugin.install.github.inspect",
            "inspect-stale-budget",
            """{"projectKey":"project-1","projectRevision":"1","repository":"owner/repo"}"""));
        await oldGateway.InspectStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));
        dispatcher.SetGateway(newGateway);
        pendingInspection.SetResult(
            FakePluginGateway.InstallPlan(oldGateway.InspectRequest!.PlanId, "project-1", "1"));
        await inspection.WaitAsync(TimeSpan.FromSeconds(2));

        Assert.AreEqual("PLUGIN_INSTALL_PLAN_STALE", reply.FailureCode);
        Assert.IsFalse(File.Exists(packagePath));
    }

    [TestMethod]
    public async Task RemoteInspectReleasesTheDownloadWhenTheProjectChangesMidDownload()
    {
        string downloadedPath = Path.Combine(
            Path.GetTempPath(), $"vibetable-mid-download-{Guid.NewGuid():N}.vtplugin");
        PluginProjectContext context = ReadyContext();
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        PluginRequestDispatcher? dispatcher = null;
        // The binding is captured before the download; the project switches while
        // the bytes arrive and the (token-ignoring) download still completes.
        var github = new FakeGitHubPluginPackageSource(async (repository, _) =>
        {
            await Task.Yield();
            dispatcher!.SetProjectContext(context with { SessionGeneration = context.SessionGeneration + 1 });
            File.WriteAllText(downloadedPath, "downloaded");
            return new DownloadedPluginPackage(
                downloadedPath, repository, "v1.0.0", "plugin.vtplugin", new string('a', 64));
        });
        dispatcher = new PluginRequestDispatcher(
            reply, surfaces, new FakePluginPackageSourcePicker(null), resources,
            githubSource: github, projectContext: () => context);
        dispatcher.SetGateway(gateway);

        await dispatcher.DispatchAsync(Request(
            "plugin.install.github.inspect",
            "inspect-mid-download-switch",
            """{"projectKey":"project-1","projectRevision":"1","repository":"owner/repo"}"""));

        Assert.AreEqual("PLUGIN_INSTALL_PLAN_STALE", reply.FailureCode);
        Assert.IsNull(gateway.InspectRequest);
        Assert.IsFalse(File.Exists(downloadedPath));
        dispatcher.Dispose();
    }

    [TestMethod]
    public async Task RemoteInspectBudgetExpiryReleasesTheCacheAndBlocksLateAdmission()
    {
        string downloadedPath = Path.Combine(
            Path.GetTempPath(), $"vibetable-inspect-budget-{Guid.NewGuid():N}.vtplugin");
        File.WriteAllText(downloadedPath, "downloaded");
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        var pendingPlan = new TaskCompletionSource<PluginRuntimeInstallPlan>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        gateway.PendingInspections.Enqueue(pendingPlan);
        using var dispatcher = new PluginRequestDispatcher(
            reply, surfaces, new FakePluginPackageSourcePicker(null), resources,
            githubSource: new FakeGitHubPluginPackageSource(downloadedPath),
            projectContext: ReadyContext,
            remoteInspectBudget: TimeSpan.FromMilliseconds(100));
        dispatcher.SetGateway(gateway);

        Task inspection = dispatcher.DispatchAsync(Request(
            "plugin.install.github.inspect",
            "inspect-budget",
            """{"projectKey":"project-1","projectRevision":"1","repository":"owner/repo"}"""));
        await gateway.InspectStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.IsTrue(File.Exists(downloadedPath));
        // The host releases the cache before an unresponsive backend finishes its frame.
        await inspection.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.AreEqual("PLUGIN_INSTALL_INSPECT_TIMEOUT", reply.FailureCode);
        Assert.IsFalse(File.Exists(downloadedPath));
        pendingPlan.SetResult(FakePluginGateway.InstallPlan(gateway.InspectRequest!.PlanId, "project-1", "1"));
    }

    [TestMethod]
    public async Task RemoteInspectBudgetCancelsAnUnresponsiveDownload()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        var github = new FakeGitHubPluginPackageSource(async (_, token) =>
        {
            // Stalls until the budget cancels the linked token.
            await Task.Delay(Timeout.InfiniteTimeSpan, token);
            return new DownloadedPluginPackage(
                "unused", "owner/repo", "v1.0.0", "plugin.vtplugin", new string('a', 64));
        });
        using var dispatcher = new PluginRequestDispatcher(
            reply, surfaces, new FakePluginPackageSourcePicker(null), resources,
            githubSource: github, projectContext: ReadyContext,
            remoteInspectBudget: TimeSpan.FromMilliseconds(100));
        dispatcher.SetGateway(gateway);

        await dispatcher.DispatchAsync(Request(
            "plugin.install.github.inspect",
            "inspect-budget-download",
            """{"projectKey":"project-1","projectRevision":"1","repository":"owner/repo"}"""));

        Assert.AreEqual("PLUGIN_INSTALL_INSPECT_TIMEOUT", reply.FailureCode);
        Assert.IsNull(gateway.InspectRequest);
    }

    [TestMethod]
    [DataRow("backend", "PLUGIN_OPERATION_FAILED")]
    [DataRow("timeout", "PLUGIN_INSTALL_INSPECT_TIMEOUT")]
    [DataRow("renderer", "PLUGIN_INSTALL_PLAN_STALE")]
    public async Task RemoteInspectBudgetStartsBeforeTheColdStartEnsure(
        string interruption,
        string expectedCode)
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        var ensureStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        CancellationToken ensureToken = default;
        var github = new FakeGitHubPluginPackageSource("never-downloaded.vtplugin");
        using var dispatcher = new PluginRequestDispatcher(
            reply, surfaces, new FakePluginPackageSourcePicker(null), resources,
            githubSource: github, projectContext: ReadyContext,
            ensureGateway: token =>
            {
                // A cold Python start that never completes on its own.
                ensureToken = token;
                ensureStarted.SetResult();
                return interruption == "backend"
                    ? Task.FromCanceled(new CancellationToken(canceled: true))
                    : Task.Delay(Timeout.InfiniteTimeSpan, token);
            },
            remoteInspectBudget: TimeSpan.FromMilliseconds(100));

        Task inspection = dispatcher.DispatchAsync(Request(
            "plugin.install.github.inspect",
            "inspect-cold-start-budget",
            """{"projectKey":"project-1","projectRevision":"1","repository":"owner/repo"}"""));
        await ensureStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));
        if (interruption == "renderer") dispatcher.RetireRendererSurfacesForRecovery();
        await inspection.WaitAsync(TimeSpan.FromSeconds(2));

        // The same budget and renderer handle govern the cold start itself:
        // the ensure token is cancelled before any download could begin.
        Assert.AreEqual(interruption != "backend", ensureToken.IsCancellationRequested);
        Assert.AreEqual(expectedCode, reply.FailureCode);
        Assert.IsNull(github.Repository);
        Assert.IsNull(gateway.InspectRequest);
    }

    [TestMethod]
    public async Task RendererRecoveryDuringRemoteDownloadRetiresItWithoutTouchingTheGateway()
    {
        string downloadedPath = Path.Combine(
            Path.GetTempPath(), $"vibetable-renderer-recovery-{Guid.NewGuid():N}.vtplugin");
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        var downloadStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var github = new FakeGitHubPluginPackageSource(async (repository, token) =>
        {
            await Task.Yield();
            downloadStarted.SetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, token);
            return new DownloadedPluginPackage(
                downloadedPath, repository, "v1.0.0", "plugin.vtplugin", new string('a', 64));
        });
        using var dispatcher = new PluginRequestDispatcher(
            reply, surfaces, new FakePluginPackageSourcePicker(@"C:\trusted\clean.vtplugin"), resources,
            githubSource: github, projectContext: ReadyContext);
        dispatcher.SetGateway(gateway);

        Task inspection = dispatcher.DispatchAsync(Request(
            "plugin.install.github.inspect",
            "inspect-renderer-recovery",
            """{"projectKey":"project-1","projectRevision":"1","repository":"owner/repo"}"""));
        await downloadStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));

        dispatcher.RetireRendererSurfacesForRecovery();

        Assert.IsTrue(github.Token.IsCancellationRequested);
        await inspection.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.AreEqual("PLUGIN_INSTALL_PLAN_STALE", reply.FailureCode);
        Assert.IsNull(gateway.InspectRequest);

        // Renderer-only: the Go epoch and the Python transport stay, so the
        // rebuilt renderer inspects and commits against the same gateway.
        await dispatcher.DispatchAsync(Request(
            "plugin.install.inspect",
            "inspect-after-renderer-recovery",
            """{"projectKey":"project-1","projectRevision":"1","sourceLocation":"host-picker"}"""));
        string planId = ((PluginRuntimeInstallPlan)reply.Payload!).PlanId;
        await dispatcher.DispatchAsync(Request(
            "plugin.install.commit",
            "commit-after-renderer-recovery",
            $$"""{"planId":"{{planId}}","projectRevision":"1"}"""));

        Assert.AreEqual("plugin.install.commit", reply.ResponseType);
        Assert.IsNull(reply.FailureCode);
    }

    [TestMethod]
    public async Task RendererRecoveryReleasesAdmittedRemotePlansButKeepsPickerPlans()
    {
        string downloadedPath = Path.Combine(
            Path.GetTempPath(), $"vibetable-admitted-remote-{Guid.NewGuid():N}.vtplugin");
        File.WriteAllText(downloadedPath, "downloaded");
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(
            reply, surfaces, new FakePluginPackageSourcePicker(@"C:\trusted\clean.vtplugin"), resources,
            githubSource: new FakeGitHubPluginPackageSource(downloadedPath), projectContext: ReadyContext);
        dispatcher.SetGateway(gateway);

        await dispatcher.DispatchAsync(Request(
            "plugin.install.github.inspect",
            "inspect-admitted-remote",
            """{"projectKey":"project-1","projectRevision":"1","repository":"owner/repo"}"""));
        string remotePlanId = ((PluginRuntimeInstallPlan)reply.Payload!).PlanId;
        await dispatcher.DispatchAsync(Request(
            "plugin.install.inspect",
            "inspect-admitted-local",
            """{"projectKey":"project-1","projectRevision":"1","sourceLocation":"host-picker"}"""));
        string localPlanId = ((PluginRuntimeInstallPlan)reply.Payload!).PlanId;
        Assert.IsTrue(File.Exists(downloadedPath));

        dispatcher.RetireRendererSurfacesForRecovery();

        // The remote plan's cache went with its lease; the picker plan, which
        // owns no download, survives the renderer-only recovery.
        Assert.IsFalse(File.Exists(downloadedPath));
        await dispatcher.DispatchAsync(Request(
            "plugin.install.commit",
            "commit-retired-remote",
            $$"""{"planId":"{{remotePlanId}}","projectRevision":"1"}"""));
        Assert.AreEqual("PLUGIN_INSTALL_PLAN_STALE", reply.FailureCode);
        Assert.IsNull(gateway.CommitRequest);
        await dispatcher.DispatchAsync(Request(
            "plugin.install.commit",
            "commit-kept-local",
            $$"""{"planId":"{{localPlanId}}","projectRevision":"1"}"""));

        Assert.AreEqual("plugin.install.commit", reply.ResponseType);
        Assert.IsNull(reply.FailureCode);
        Assert.AreEqual(localPlanId, gateway.CommitRequest!.Plan.PlanId);
    }

    [TestMethod]
    [DataRow("terminate", false)]
    [DataRow("clear", false)]
    // A transport that never observes the token still finishes: the retired
    // gateway must not be asked to inspect that stale package either.
    [DataRow("terminate", true)]
    [DataRow("clear", true)]
    public async Task SameEpochGatewayRetirementCancelsTheRemoteDownload(
        string retirement,
        bool ignoreToken)
    {
        string downloadedPath = Path.Combine(
            Path.GetTempPath(), $"vibetable-retired-gateway-{Guid.NewGuid():N}.vtplugin");
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        using var replacement = new FakePluginGateway();
        var downloadStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var retired = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var github = new FakeGitHubPluginPackageSource(async (repository, token) =>
        {
            downloadStarted.SetResult();
            if (ignoreToken)
            {
                await retired.Task;
            }
            else
            {
                await Task.Delay(Timeout.InfiniteTimeSpan, token);
            }
            File.WriteAllText(downloadedPath, "downloaded");
            return new DownloadedPluginPackage(
                downloadedPath, repository, "v1.0.0", "plugin.vtplugin", new string('a', 64));
        });
        using var dispatcher = new PluginRequestDispatcher(
            reply, surfaces, new FakePluginPackageSourcePicker(null), resources,
            githubSource: github, projectContext: ReadyContext);
        dispatcher.SetGateway(gateway);

        Task inspection = dispatcher.DispatchAsync(Request(
            "plugin.install.github.inspect",
            "inspect-gateway-retired",
            """{"projectKey":"project-1","projectRevision":"1","repository":"owner/repo"}"""));
        await downloadStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));

        // Python-only exit or same-Go-epoch clear: the shared authority epoch
        // stays alive, so the transport's own handle must cancel the download.
        if (retirement == "terminate") gateway.RaiseTerminated();
        else dispatcher.ClearGatewayAfterAuthorityTransition(gateway);
        Assert.IsTrue(github.Token.IsCancellationRequested);
        retired.SetResult();
        await inspection.WaitAsync(TimeSpan.FromSeconds(2));

        Assert.AreEqual("PLUGIN_INSTALL_PLAN_STALE", reply.FailureCode);
        Assert.IsNull(gateway.InspectRequest);
        Assert.IsFalse(File.Exists(downloadedPath));
        // The Go epoch survived: a restarted client is rebound without a transition.
        dispatcher.SetGatewayAfterAuthorityTransition(replacement, ReadyContext());
        Assert.IsTrue(dispatcher.HasGateway);
    }

    private static HostInstallPlanLease AssertSingle(IReadOnlyList<HostInstallPlanLease> leases)
    {
        Assert.AreEqual(1, leases.Count);
        return leases[0];
    }

    [TestMethod]
    public async Task InspectFromAReplacedGatewayCannotBeAdmitted()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var oldGateway = new FakePluginGateway();
        using var newGateway = new FakePluginGateway();
        var pendingPlan = new TaskCompletionSource<PluginRuntimeInstallPlan>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        oldGateway.PendingInspections.Enqueue(pendingPlan);
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(@"C:\trusted\clean.vtplugin"),
            resources,
            projectContext: ReadyContext);
        dispatcher.SetGateway(oldGateway);

        Task pending = dispatcher.DispatchAsync(Request(
            "plugin.install.inspect",
            "inspect-old-gateway",
            """{"projectKey":"project-1","projectRevision":"1","sourceLocation":"host-picker"}"""));
        await oldGateway.InspectStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));
        dispatcher.SetGateway(newGateway);
        pendingPlan.SetResult(FakePluginGateway.InstallPlan(oldGateway.InspectRequest!.PlanId, "project-1", "1"));
        await pending;

        Assert.AreEqual("PLUGIN_INSTALL_PLAN_STALE", reply.FailureCode);
        Assert.IsNull(newGateway.InspectRequest);
    }

    [TestMethod]
    [DataRow("context")]
    [DataRow("gateway")]
    [DataRow("dispose")]
    public async Task PendingRemoteInspectionCannotCrossLifecycleTransition(string transition)
    {
        string downloadedPath = Path.Combine(
            Path.GetTempPath(), $"vibetable-pending-transition-{Guid.NewGuid():N}.vtplugin");
        File.WriteAllText(downloadedPath, "downloaded");
        PluginProjectContext context = ReadyContext();
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var oldGateway = new FakePluginGateway();
        using var newGateway = new FakePluginGateway();
        var pendingPlan = new TaskCompletionSource<PluginRuntimeInstallPlan>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        oldGateway.PendingInspections.Enqueue(pendingPlan);
        var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(null),
            resources,
            githubSource: new FakeGitHubPluginPackageSource(downloadedPath),
            projectContext: () => context);
        dispatcher.SetGateway(oldGateway);

        Task pending = dispatcher.DispatchAsync(Request(
            "plugin.install.github.inspect",
            $"inspect-before-{transition}",
            """{"projectKey":"project-1","projectRevision":"1","repository":"owner/repo"}"""));
        await oldGateway.InspectStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));
        switch (transition)
        {
            case "context":
                context = context with { SessionGeneration = 2 };
                dispatcher.SetProjectContext(context);
                break;
            case "gateway":
                dispatcher.SetGateway(newGateway);
                break;
            default:
                dispatcher.Dispose();
                break;
        }
        pendingPlan.SetResult(FakePluginGateway.InstallPlan(oldGateway.InspectRequest!.PlanId, "project-1", "1"));
        await pending;

        Assert.AreEqual("PLUGIN_INSTALL_PLAN_STALE", reply.FailureCode);
        Assert.IsNull(newGateway.InspectRequest);
        Assert.IsFalse(File.Exists(downloadedPath));
        dispatcher.Dispose();
    }

    [TestMethod]
    public async Task InspectInstallRejectsRendererSuppliedNativePathBeforeGateway()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(@"C:\trusted\clean.vtplugin"),
            resources);
        dispatcher.SetGateway(gateway);

        await dispatcher.DispatchAsync(Request(
            "plugin.install.inspect",
            "inspect-raw",
            """{"projectKey":"project-1","projectRevision":"r1","sourceLocation":"C:/untrusted/evil.vtplugin"}"""));

        Assert.AreEqual("PLUGIN_SOURCE_NOT_HOST_SELECTED", reply.FailureCode);
        Assert.IsNull(gateway.InspectRequest);
    }

    [TestMethod]
    public async Task GitHubInspectUsesNativeDownloadAndCancelReleasesItsLease()
    {
        string downloadedPath = Path.Combine(
            Path.GetTempPath(),
            $"vibetable-plugin-download-{Guid.NewGuid():N}.vtplugin");
        File.WriteAllText(downloadedPath, "downloaded");
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        var github = new FakeGitHubPluginPackageSource(downloadedPath);
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(null),
            resources,
            githubSource: github,
            projectContext: ReadyContext);
        dispatcher.SetGateway(gateway);

        await dispatcher.DispatchAsync(Request(
            "plugin.install.github.inspect",
            "inspect-github",
            """{"projectKey":"project-1","projectRevision":"r1","repository":"owner/repo"}"""));

        Assert.AreEqual("owner/repo", github.Repository);
        Assert.AreEqual(downloadedPath, gateway.InspectRequest?.SourceLocation);
        var plan = (PluginRuntimeInstallPlan)reply.Payload!;
        Assert.AreEqual(PluginRequestDispatcher.HostManagedSource, plan.SourceLocation);
        // The backend echoes the host-generated plan identity.
        Assert.AreEqual(gateway.InspectRequest?.PlanId, plan.PlanId);
        Assert.IsTrue(File.Exists(downloadedPath));

        await dispatcher.DispatchAsync(Request(
            "plugin.install.cancel",
            "cancel-github",
            $$"""{"planId":"{{plan.PlanId}}"}"""));

        Assert.AreEqual(new PluginInstallCancelResult(true), reply.Payload);
        Assert.IsFalse(File.Exists(downloadedPath));
    }

    [TestMethod]
    public async Task ReplacingGatewayReleasesTheRemotePackage()
    {
        string downloadedPath = Path.Combine(
            Path.GetTempPath(),
            $"vibetable-plugin-download-{Guid.NewGuid():N}.vtplugin");
        File.WriteAllText(downloadedPath, "downloaded");
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var oldGateway = new FakePluginGateway();
        using var replacementGateway = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(null),
            resources,
            githubSource: new FakeGitHubPluginPackageSource(downloadedPath),
            projectContext: ReadyContext);
        dispatcher.SetGateway(oldGateway);
        await dispatcher.DispatchAsync(Request(
            "plugin.install.github.inspect",
            "inspect-before-rebind",
            """{"projectKey":"project-1","projectRevision":"1","repository":"owner/repo"}"""));

        dispatcher.SetGateway(replacementGateway);

        Assert.IsFalse(File.Exists(downloadedPath));
        Assert.IsFalse(ReferenceEquals(oldGateway, replacementGateway));
    }

    [TestMethod]
    public async Task CancelAndDisposeRaceStillReleaseRemotePackage()
    {
        string downloadedPath = Path.Combine(
            Path.GetTempPath(),
            $"vibetable-plugin-download-{Guid.NewGuid():N}.vtplugin");
        File.WriteAllText(downloadedPath, "downloaded");
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(null),
            resources,
            githubSource: new FakeGitHubPluginPackageSource(downloadedPath),
            projectContext: ReadyContext);
        dispatcher.SetGateway(gateway);
        await dispatcher.DispatchAsync(Request(
            "plugin.install.github.inspect",
            "inspect-before-dispose-race",
            """{"projectKey":"project-1","projectRevision":"1","repository":"owner/repo"}"""));
        string racedPlanId = ((PluginRuntimeInstallPlan)reply.Payload!).PlanId;
        using var barrier = new Barrier(2);

        Task cancel = Task.Run(async () =>
        {
            barrier.SignalAndWait();
            try
            {
                await dispatcher.DispatchAsync(Request(
                    "plugin.install.cancel",
                    "cancel-dispose-race",
                    $$"""{"planId":"{{racedPlanId}}"}"""));
            }
            catch (ObjectDisposedException)
            {
                // Dispose won the barrier; it owns the same cleanup transfer.
            }
        });
        Task dispose = Task.Run(() =>
        {
            barrier.SignalAndWait();
            dispatcher.Dispose();
        });
        await Task.WhenAll(cancel, dispose);

        Assert.IsFalse(File.Exists(downloadedPath));
    }

    [TestMethod]
    public async Task ANewInspectionDoesNotReleaseAnUnrelatedRemotePlan()
    {
        string downloadedPath = Path.Combine(
            Path.GetTempPath(),
            $"vibetable-plugin-download-{Guid.NewGuid():N}.vtplugin");
        File.WriteAllText(downloadedPath, "downloaded");
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(@"C:\trusted\local-plugin"),
            resources,
            githubSource: new FakeGitHubPluginPackageSource(downloadedPath),
            projectContext: ReadyContext);
        dispatcher.SetGateway(gateway);

        await dispatcher.DispatchAsync(Request(
            "plugin.install.github.inspect",
            "inspect-remote",
            """{"projectKey":"project-1","projectRevision":"r1","repository":"owner/repo"}"""));
        string remotePlanId = ((PluginRuntimeInstallPlan)reply.Payload!).PlanId;
        await dispatcher.DispatchAsync(Request(
            "plugin.install.inspect",
            "inspect-local",
            """{"projectKey":"project-1","projectRevision":"r1","sourceLocation":"host-picker"}"""));

        Assert.IsTrue(File.Exists(downloadedPath));
        await dispatcher.DispatchAsync(Request(
            "plugin.install.cancel",
            "cancel-remote",
            $$"""{"planId":"{{remotePlanId}}"}"""));
        Assert.IsFalse(File.Exists(downloadedPath));
    }

    [TestMethod]
    public void CatalogEventRemovesNativeSourceLocationBeforeWebNotification()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(null),
            resources,
            projectContext: ReadyContext);
        dispatcher.SetGateway(gateway);

        gateway.RaiseCatalogChanged();
        Assert.IsNull(reply.NotificationType, "Python catalog notifications are retired.");
        PluginEventEnvelope projected = dispatcher.ProjectCatalogEvent(JsonSerializer.SerializeToElement(
            new PluginEventEnvelope(PluginContractVersions.Event, "plugin.catalog.changed", "project-1",
                gateway.CatalogSnapshot.PluginId, gateway.CatalogSnapshot.Revision,
                JsonSerializer.SerializeToElement(gateway.CatalogSnapshot))));
        string serialized = JsonSerializer.Serialize(projected);
        Assert.IsFalse(serialized.Contains("package.vtplugin", StringComparison.OrdinalIgnoreCase));
        Assert.IsTrue(serialized.Contains(PluginRequestDispatcher.HostManagedSource, StringComparison.Ordinal));
    }

    [TestMethod]
    [DataRow("3.x", false)]
    [DataRow("3.x", true)]
    public async Task CatalogProjectionCreatesSafeCustomSurfaceWithoutExposingPackagePath(string apiVersion, bool sharedEntry)
    {
        string packageRoot = Path.Combine(
            Path.GetTempPath(),
            $"vibetable-dispatcher-{Guid.NewGuid():N}");
        Directory.CreateDirectory(Path.Combine(packageRoot, "ui"));
        try
        {
            var action = new PluginRuntimeAction(
                "open-dashboard",
                new Dictionary<string, string> { ["en-US"] = "Open dashboard" },
                new Dictionary<string, string>(),
                "local",
                PluginRisk.Destructive,
                "manual",
                [],
                JsonSerializer.SerializeToElement(new { selection = "one-or-more" }),
                apiVersion == "3.x" ? null : "dist/workers/open-dashboard.js",
                null,
                null,
                null);
            var manifest = FakePluginGateway.DefaultSnapshot.Manifest with
            {
                Schema = apiVersion == "3.x" ? "vibetable.plugin-manifest.v2" : "vibetable.plugin-manifest.v1",
                Compatibility = JsonSerializer.SerializeToElement(new { pluginApi = apiVersion }),
                Actions = [action, action with { ActionId = "other", Risk = PluginRisk.Write, Requires = JsonSerializer.SerializeToElement(new { selection = "exactly-one" }) }],
                Ui = JsonSerializer.SerializeToElement(new
                {
                    customViews = new[]
                    {
                        new
                        {
                            viewId = "dashboard",
                            actionId = "open-dashboard",
                            entry = "ui/index.html",
                        },
                        new { viewId = "other", actionId = "other", entry = sharedEntry ? "ui/index.html" : "ui/other.html" },
                    },
                }),
            };
            var reply = new RecordingReplySink();
            var surfaces = new PluginSurfaceSessionManager();
            var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
            using var gateway = new FakePluginGateway
            {
                CatalogSnapshot = FakePluginGateway.DefaultSnapshot with
                {
                    SourceLocation = packageRoot,
                    Manifest = manifest,
                },
            };
            string currentCacheRoot = packageRoot;
            using var dispatcher = new PluginRequestDispatcher(
                reply,
                surfaces,
                new FakePluginPackageSourcePicker(null),
                resources,
                projectContext: ReadyContext,
                sharedRpc: (_, _, _) => Task.FromResult(JsonSerializer.SerializeToElement(new[] { gateway.CatalogSnapshot })),
                packageCacheRoot: _ => currentCacheRoot);
            string retained = PluginRetainedPackage.PathFor(packageRoot, gateway.CatalogSnapshot.PackageHash)!;
            using (var package = System.IO.Compression.ZipFile.Open(retained, System.IO.Compression.ZipArchiveMode.Create))
                { package.CreateEntry("ui/index.html"); package.CreateEntry("ui/other.html"); }
            dispatcher.SetGateway(gateway);

            await dispatcher.DispatchAsync(Request(
                "plugin.catalog.list",
                "catalog-surface",
                """{"projectKey":"project-1"}"""));

            string serialized = JsonSerializer.Serialize(reply.Payload);
            Assert.IsFalse(serialized.Contains(packageRoot, StringComparison.OrdinalIgnoreCase));
            Assert.IsTrue(serialized.Contains("surfaceToken", StringComparison.Ordinal));
            Assert.IsTrue(serialized.Contains(
                ".plugins.vibetable.local/ui/index.html",
                StringComparison.Ordinal));

            foreach (var view in JsonSerializer.SerializeToElement(reply.Payload, new JsonSerializerOptions(JsonSerializerDefaults.Web)).EnumerateArray().Single().GetProperty("manifest").GetProperty("ui").GetProperty("customViews").EnumerateArray())
            {
                Assert.IsTrue(surfaces.TryGet(view.GetProperty("surfaceToken").GetString()!, out var bound));
                string actionId = view.GetProperty("actionId").GetString()!;
                Assert.AreEqual(actionId, bound!.ActionId);
                Assert.AreEqual(actionId == "other" ? PluginRisk.Write : PluginRisk.Destructive, bound.Risk);
                Assert.AreEqual(view.GetProperty("entry").GetString(), bound.Entry);
            }

            Dictionary<string, string> Tokens() => JsonSerializer.SerializeToElement(reply.Payload, new JsonSerializerOptions(JsonSerializerDefaults.Web))
                .EnumerateArray().Single().GetProperty("manifest").GetProperty("ui").GetProperty("customViews").EnumerateArray()
                .ToDictionary(view => view.GetProperty("actionId").GetString()!, view => view.GetProperty("surfaceToken").GetString()!);
            var originalTokens = Tokens();
            Assert.AreNotEqual(originalTokens["open-dashboard"], originalTokens["other"]);
            await dispatcher.DispatchAsync(Request("plugin.catalog.list", "repeat-catalog", """{"projectKey":"project-1"}"""));
            CollectionAssert.AreEquivalent(originalTokens.ToArray(), Tokens().ToArray());
            if (sharedEntry)
            {
                surfaces.TryGet(originalTokens["open-dashboard"], out var firstFrame);
                surfaces.TryGet(originalTokens["other"], out var secondFrame);
                Assert.AreEqual(firstFrame!.DocumentUri, secondFrame!.DocumentUri);
                using var authority = new ProductAuthorityEpoch();
                var tasks = new HostPluginTaskRegistry(authority);
                using var api = new PluginSurfaceApi(surfaces, tasks, () => null, reply);
                string forged = JsonSerializer.Serialize(new { contract = PluginSurfaceApi.Contract, surfaceToken = secondFrame.SurfaceToken,
                    requestId = "cross-action", method = "context.read", @params = new { } });
                string denied = await api.HandleAsync(firstFrame.SurfaceToken, firstFrame.DocumentUri.AbsoluteUri, forged);
                Assert.AreEqual("plugin_source_denied", JsonDocument.Parse(denied).RootElement.GetProperty("error").GetProperty("code").GetString());
            }
            if (apiVersion == "3.x")
            {
                foreach (string id in new[] { "open-dashboard", "other" })
                {
                    foreach (int count in new[] { 0, 1, 2 })
                    {
                        surfaces.TryGet(originalTokens[id], out var before);
                        bool available = id == "other" ? count == 1 : count > 0;
                        var context = new PluginRuntimeCommandContext("vibetable.command-context.v1", "project-1", id,
                            Enumerable.Range(0, count).Select(index => JsonSerializer.SerializeToElement(id + index)).ToArray(),
                            JsonSerializer.SerializeToElement(new { action = id, count }), "zh-CN", "light", "comfortable", JsonSerializer.SerializeToElement(new { }), "test");
                        await dispatcher.DispatchAsync(Request("plugin.action.describe", $"requires-{id}-{count}",
                            JsonSerializer.Serialize(new PluginDescribeActionParams("project-1", "com.acme.clean", id, context), new JsonSerializerOptions(JsonSerializerDefaults.Web))));
                        var availability = Assert.IsInstanceOfType<PluginRuntimeActionAvailability>(reply.Payload);
                        Assert.AreEqual(available, availability.Available, $"{id} selection count {count}");
                        surfaces.TryGet(originalTokens[id], out var after);
                        if (!available)
                        {
                            CollectionAssert.AreEqual(new[] { id == "other" ? "single_selection_required" : "selection_required" }, availability.Reasons.ToArray());
                            Assert.AreSame(before!.InvocationContext, after!.InvocationContext);
                        }
                        else Assert.AreEqual(JsonSerializer.Serialize(context), JsonSerializer.Serialize(after!.InvocationContext));
                    }
                }
                surfaces.TryGet(originalTokens["open-dashboard"], out var many);
                surfaces.TryGet(originalTokens["other"], out var single);
                Assert.AreEqual(2, many!.InvocationContext!.SelectedKeys.Count);
                Assert.AreEqual("open-dashboard", many.InvocationContext.Collection);
                Assert.AreEqual("open-dashboard", many.InvocationContext.QuerySnapshot!.Value.GetProperty("action").GetString());
                Assert.AreEqual(1, single!.InvocationContext!.SelectedKeys.Count);
                Assert.AreEqual("other", single.InvocationContext.Collection);
                Assert.AreEqual("other", single.InvocationContext.QuerySnapshot!.Value.GetProperty("action").GetString());
            }
            resources.CloseSurface(originalTokens["open-dashboard"]);
            await dispatcher.DispatchAsync(Request("plugin.catalog.list", "reopen-catalog", """{"projectKey":"project-1"}"""));
            Assert.AreNotEqual(originalTokens["open-dashboard"], Tokens()["open-dashboard"]);
            Assert.AreEqual(originalTokens["other"], Tokens()["other"]);

            // A relocated workspace must not reuse the original source path or
            // the old runtime's retained resource when its local cache is absent.
            currentCacheRoot = Path.Combine(packageRoot, "relocated", "state", "plugin-packages");
            await dispatcher.DispatchAsync(Request(
                "plugin.catalog.list", "catalog-relocated-empty",
                """{"projectKey":"project-1"}"""));
            serialized = JsonSerializer.Serialize(reply.Payload);
            Assert.IsFalse(serialized.Contains("surfaceToken", StringComparison.Ordinal));
            Assert.IsFalse(serialized.Contains("plugins.vibetable.local", StringComparison.Ordinal));
            Assert.IsFalse(serialized.Contains(packageRoot, StringComparison.OrdinalIgnoreCase));

            Directory.CreateDirectory(currentCacheRoot);
            string localArchive = PluginRetainedPackage.PathFor(currentCacheRoot, gateway.CatalogSnapshot.PackageHash)!;
            Directory.CreateDirectory(localArchive);
            await dispatcher.DispatchAsync(Request(
                "plugin.catalog.list", "catalog-relocated-directory",
                """{"projectKey":"project-1"}"""));
            Assert.IsFalse(JsonSerializer.Serialize(reply.Payload).Contains("surfaceToken", StringComparison.Ordinal));
            Directory.Delete(localArchive);
            File.Copy(retained, localArchive);
            await dispatcher.DispatchAsync(Request(
                "plugin.catalog.list", "catalog-relocated-retained",
                """{"projectKey":"project-1"}"""));
            Assert.IsTrue(JsonSerializer.Serialize(reply.Payload).Contains("surfaceToken", StringComparison.Ordinal));
        }
        finally
        {
            Directory.Delete(packageRoot, recursive: true);
        }
    }

    private const string StartActionPayload = """{"projectKey":"project-1","pluginId":"com.acme.clean","actionId":"clean","context":{"contract":"vibetable.command-context.v1","projectKey":"project-1","collection":null,"selectedKeys":[],"querySnapshot":null,"locale":"zh-CN","theme":"light","density":"comfortable","user":{},"hostVersion":"1.0.0"},"input":{}}""";

    private static PluginRuntimeTaskSnapshot TaskState(
        PluginRuntimeTaskSnapshot started,
        string state,
        bool cancelRequested = false) => started with { State = state, CancelRequested = cancelRequested };

    [TestMethod]
    public async Task RegistryKeepsBoundedTerminalHistoryAcrossClientLoss()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var first = new FakePluginGateway();
        using var second = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(
            reply,
            surfaces,
            new FakePluginPackageSourcePicker(null),
            resources,
            projectContext: ReadyContext);
        dispatcher.SetGateway(first);
        dispatcher.SetWorkspaceContext(ReadyContext());
        PluginRuntimeTaskSnapshot? oldest = null;
        PluginRuntimeTaskSnapshot? newest = null;
        for (int index = 0; index < 300; index++)
        {
            var started = CreateNativeTask(dispatcher, $"history-{index}");
            dispatcher.Tasks.FinishNative(started.TaskId, "succeeded");
            if (index == 0) oldest = started;
            newest = started;
        }

        var history = dispatcher.Tasks.ProjectHistory(ReadyContext());
        Assert.AreEqual(256, history.Count);
        Assert.IsFalse(history.Any(envelope => envelope.EntityId == oldest!.TaskId));
        Assert.IsTrue(history.Any(envelope => envelope.EntityId == newest!.TaskId));
        Assert.IsTrue(history.All(envelope => envelope.EventType == "plugin.task.changed"));

        // Replacing the client settles nothing (all terminal) but must keep
        // the recent terminal states queryable for the same workspace.
        dispatcher.SetGateway(second);
        await dispatcher.DispatchAsync(Request(
            "plugin.task.get", "get-newest-after-rebind",
            $$"""{"taskId":"{{newest!.TaskId}}"}"""));
        Assert.AreEqual("succeeded", AssertIsTaskSnapshot(reply.Payload).State);

        await dispatcher.DispatchAsync(Request(
            "plugin.task.get", "get-oldest-pruned",
            $$"""{"taskId":"{{oldest!.TaskId}}"}"""));
        Assert.AreEqual("PLUGIN_TASK_NOT_FOUND", reply.FailureCode);
    }

    [TestMethod]
    public async Task OldPackageInspectionReturnsDiagnosisWithoutAdmittingInstallPlan()
    {
        var reply = new RecordingReplySink(); var surfaces = new PluginSurfaceSessionManager();
        using var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway
        {
            CatalogSnapshot = FakePluginGateway.DefaultSnapshot with
            {
                Manifest = FakePluginGateway.DefaultSnapshot.Manifest with
                {
                    Schema = "vibetable.plugin-manifest.v1",
                    Compatibility = JsonSerializer.SerializeToElement(new { pluginApi = "2.x" }),
                },
            },
        };
        gateway.InspectionManifest = gateway.CatalogSnapshot.Manifest;
        using var dispatcher = new PluginRequestDispatcher(reply, surfaces, new FakePluginPackageSourcePicker("legacy.vtplugin"), resources, projectContext: ReadyContext);
        dispatcher.SetGateway(gateway);
        await dispatcher.DispatchAsync(Request("plugin.install.inspect", "legacy-inspect", """{"projectKey":"project-1","projectRevision":"revision-1","sourceLocation":"host-picker"}"""));
        var plan = Assert.IsInstanceOfType<PluginRuntimeInstallPlan>(reply.Payload);
        CollectionAssert.Contains(plan.BlockingReasons!.ToArray(), "plugin_worker_retired");
        Assert.AreEqual("vibetable.plugin-manifest.v1", plan.Manifest.Schema);
        Assert.AreEqual(PluginRequestDispatcher.HostManagedSource, plan.SourceLocation);
        await dispatcher.DispatchAsync(Request("plugin.install.commit", "legacy-commit", JsonSerializer.Serialize(new { planId = plan.PlanId, projectRevision = plan.ProjectRevision })));
        Assert.AreEqual("PLUGIN_INSTALL_PLAN_STALE", reply.FailureCode);
        Assert.IsNull(gateway.CommitRequest);
    }

    [TestMethod]
    public async Task NativeTaskQueriesCancelAndSuccessKeepTheirHostIdentity()
    {
        var reply = new RecordingReplySink();
        var surfaces = new PluginSurfaceSessionManager();
        using var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(reply, surfaces, new FakePluginPackageSourcePicker(null), resources, projectContext: ReadyContext);
        dispatcher.SetGateway(gateway); dispatcher.SetWorkspaceContext(ReadyContext());
        var task = CreateNativeTask(dispatcher, "owned");
        gateway.RaiseTaskChanged(task with { State = "succeeded", InstallationId = "forged", SurfaceToken = "forged" });
        await dispatcher.DispatchAsync(Request("plugin.task.get", "get", JsonSerializer.Serialize(new { taskId = task.TaskId })));
        var running = AssertIsTaskSnapshot(reply.Payload);
        Assert.AreEqual("running", running.State);
        Assert.AreEqual("record-original", running.InstallationId);
        Assert.AreEqual("native-frame", running.SurfaceToken);
        await dispatcher.DispatchAsync(Request("plugin.task.cancel", "cancel", JsonSerializer.Serialize(new { taskId = task.TaskId })));
        Assert.IsTrue(AssertIsTaskSnapshot(reply.Payload).CancelRequested);
        Assert.AreEqual(0, gateway.CancelTaskCalls);
        dispatcher.Tasks.FinishNative(task.TaskId, "succeeded");
        await dispatcher.DispatchAsync(Request("plugin.task.cancel", "late-cancel", JsonSerializer.Serialize(new { taskId = task.TaskId })));
        Assert.AreEqual("succeeded", AssertIsTaskSnapshot(reply.Payload).State);
    }

    [TestMethod]
    public void PythonGatewayTerminationCannotInventOutcomeForNativeTask()
    {
        var reply = new RecordingReplySink(); var surfaces = new PluginSurfaceSessionManager();
        using var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(reply, surfaces, new FakePluginPackageSourcePicker(null), resources, projectContext: ReadyContext);
        dispatcher.SetGateway(gateway); dispatcher.SetWorkspaceContext(ReadyContext());
        var task = CreateNativeTask(dispatcher, "independent");
        gateway.RaiseTerminated();
        Assert.IsTrue(dispatcher.Tasks.TryGetTask(task.TaskId, out var running));
        Assert.AreEqual("running", running.State);
        Assert.IsFalse(running.CancelRequested);
        dispatcher.Tasks.FinishNative(task.TaskId, "succeeded");
        Assert.IsTrue(dispatcher.Tasks.TryGetTask(task.TaskId, out var completed));
        Assert.AreEqual("succeeded", completed.State);
    }

    [TestMethod]
    public async Task NativeConfirmationUsesExactIdentitySingleDecisionAndRetiredEpoch()
    {
        var reply = new RecordingReplySink(); var surfaces = new PluginSurfaceSessionManager();
        using var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var dispatcher = new PluginRequestDispatcher(reply, surfaces, new FakePluginPackageSourcePicker(null), resources, projectContext: ReadyContext);
        dispatcher.SetProjectContext(ReadyContext()); dispatcher.SetWorkspaceContext(ReadyContext());
        var plan = JsonSerializer.SerializeToElement(new { collection = "orders", operations = new[] { new { kind = "update", primaryKey = "r1" } } });
        var task = CreateNativeTask(dispatcher, "confirmation");
        var pending = dispatcher.Tasks.NativeConfirmation(task.TaskId, plan, 1);
        string interaction = pending.Envelope.Snapshot.GetProperty("pendingConfirmation").GetProperty("interactionId").GetString()!;
        Assert.AreEqual("expired", dispatcher.Tasks.BeginInteractionResolve(new(task.RunId, "wrong", "approved")).Status);
        Assert.IsFalse(pending.Decision.IsCompleted);
        Assert.AreEqual("resolved", dispatcher.Tasks.BeginInteractionResolve(new(task.RunId, interaction, "approved")).Status);
        Assert.IsTrue(await pending.Decision);
        var repeated = dispatcher.Tasks.BeginInteractionResolve(new(task.RunId, interaction, "rejected"));
        Assert.AreEqual("already-resolved", repeated.Status); Assert.AreEqual("approved", repeated.Decision);
        var stale = CreateNativeTask(dispatcher, "stale-confirmation");
        var stalePending = dispatcher.Tasks.NativeConfirmation(stale.TaskId, plan, 1);
        string staleId = stalePending.Envelope.Snapshot.GetProperty("pendingConfirmation").GetProperty("interactionId").GetString()!;
        dispatcher.SetProjectContext(ReadyContext() with { SessionGeneration = 2 });
        Assert.AreEqual("expired", dispatcher.Tasks.BeginInteractionResolve(new(stale.RunId, staleId, "approved")).Status);
        Assert.IsFalse(stalePending.Decision.IsCompleted);
    }

    [TestMethod]
    public void LegacyNotificationsCannotCreateOrOverwriteNativeState()
    {
        var reply = new RecordingReplySink(); var surfaces = new PluginSurfaceSessionManager();
        using var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var gateway = new FakePluginGateway();
        using var dispatcher = new PluginRequestDispatcher(reply, surfaces, new FakePluginPackageSourcePicker(null), resources, projectContext: ReadyContext);
        dispatcher.SetGateway(gateway); dispatcher.SetWorkspaceContext(ReadyContext());
        var task = CreateNativeTask(dispatcher, "legacy-injection");
        int before = reply.NotificationCount;
        gateway.RaiseInteractionRequested(task.RunId); gateway.RaiseFileRequested();
        gateway.RaiseTaskChanged(task with { State = "succeeded" });
        Assert.AreEqual(before, reply.NotificationCount);
        Assert.IsFalse(dispatcher.Tasks.IsInteractionPending(new(task.RunId, "interaction-1", "approved")));
        Assert.IsTrue(dispatcher.Tasks.TryGetTask(task.TaskId, out var running)); Assert.AreEqual("running", running.State);
        var unknown = new PluginRuntimeSafeError("vibetable.plugin-error.v1", "plugin_commit_unknown", "核对权威结果", "none", task.PluginId, task.ActionId, task.RunId, new Dictionary<string, JsonElement>(), null);
        dispatcher.Tasks.FinishNative(task.TaskId, "aborted", error: unknown);
        gateway.RaiseTaskChanged(task with { State = "succeeded" });
        Assert.IsTrue(dispatcher.Tasks.TryGetTask(task.TaskId, out var sticky)); Assert.AreEqual("aborted", sticky.State);
        Assert.AreEqual("plugin_commit_unknown", sticky.Error!.Code);
    }

    [TestMethod]
    [DataRow("plugin.action.start")]
    [DataRow("plugin.action.describe")]
    public async Task RetiredActionsRejectBeforeLazyGatewayStartup(string type)
    {
        var reply = new RecordingReplySink(); var surfaces = new PluginSurfaceSessionManager();
        using var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        int starts = 0;
        using var dispatcher = new PluginRequestDispatcher(reply, surfaces, new FakePluginPackageSourcePicker(null), resources,
            projectContext: ReadyContext, ensureGateway: _ => { starts++; return Task.CompletedTask; });
        await dispatcher.DispatchAsync(Request(type, "old", StartActionPayload));
        Assert.AreEqual("plugin_worker_retired", reply.FailureCode);
        Assert.AreEqual(0, starts);
        Assert.AreEqual(0, dispatcher.Tasks.ProjectHistory(ReadyContext()).Count);
    }

    [TestMethod]
    public async Task ForeignWorkspaceSessionCannotQueryAnotherWorkspacesNativeTask()
    {
        var reply = new RecordingReplySink(); var surfaces = new PluginSurfaceSessionManager();
        using var resources = new PluginWebViewResourceHost(new PluginResourceHost(), surfaces);
        using var dispatcher = new PluginRequestDispatcher(reply, surfaces, new FakePluginPackageSourcePicker(null), resources, projectContext: ReadyContext);
        dispatcher.SetProjectContext(ReadyContext()); dispatcher.SetWorkspaceContext(ReadyContext());
        var task = CreateNativeTask(dispatcher, "foreign");
        dispatcher.SetWorkspaceContext(new("local:other", "other:2", 2));
        await dispatcher.DispatchAsync(Request("plugin.task.get", "foreign", JsonSerializer.Serialize(new { taskId = task.TaskId })));
        Assert.AreEqual("PLUGIN_TASK_NOT_FOUND", reply.FailureCode);
    }

    private static PluginRuntimeTaskSnapshot CreateNativeTask(PluginRequestDispatcher dispatcher, string suffix)
    {
        var task = new PluginRuntimeTaskSnapshot($"native-task-{suffix}", $"native-run-{suffix}", "com.acme.clean", "1.0.0", "save", "project-1",
            null, 1, PluginRisk.Write, "running", false, null, null, null, InstallationRevision: 7, InstallationId: "record-original", SurfaceToken: "native-frame");
        dispatcher.Tasks.NativeTask(dispatcher.Tasks.CaptureNative()!, task);
        return task;
    }

    private static PluginRuntimeTaskSnapshot AssertIsTaskSnapshot(object? payload)
        => Assert.IsInstanceOfType<PluginRuntimeTaskSnapshot>(payload)
            ?? throw new InvalidOperationException("task snapshot payload is required");

    private static RoutedWebRequest Request(string type, string requestId, string payload)
    {
        using var document = JsonDocument.Parse(payload);
        return new RoutedWebRequest(type, requestId, document.RootElement.Clone(), string.Empty);
    }

    private sealed class RecordingReplySink : IWebReplySink
    {
        public string? ResponseType { get; private set; }
        public string? RequestId { get; private set; }
        public object? Payload { get; private set; }
        public string? FailureCode { get; private set; }
        public int NotificationCount { get; private set; }
        public string? NotificationType { get; private set; }
        public object? NotificationPayload { get; private set; }

        public void PostNotification(string type, object? payload)
        {
            NotificationCount++;
            NotificationType = type;
            NotificationPayload = payload;
        }

        public void PostResponse(string type, string? requestId, object? payload)
        {
            if (requestId is null)
            {
                PostNotification(type, payload);
                return;
            }
            FailureCode = null;
            ResponseType = type;
            RequestId = requestId;
            Payload = payload;
        }

        public void PostOperationFailed(
            string? requestId,
            string message,
            string? code = null,
            string? operation = null,
            string? operationId = null)
        {
            RequestId = requestId;
            FailureCode = code;
        }
    }

    private sealed class FakePluginPackageSourcePicker(string? selectedPath)
        : IPluginPackageSourcePicker
    {
        public Task<string?> PickAsync(PluginPackagePickKind kind, CancellationToken token)
            => System.Threading.Tasks.Task.FromResult(selectedPath);
    }

    private sealed class FakeGitHubPluginPackageSource : IGitHubPluginPackageSource
    {
        private readonly Func<string, CancellationToken, Task<DownloadedPluginPackage>> _download;

        public string? Repository { get; private set; }

        public CancellationToken Token { get; private set; }

        public FakeGitHubPluginPackageSource(string path)
            : this((repository, _) => Task.FromResult(new DownloadedPluginPackage(
                path, repository, "v1.0.0", "plugin.vtplugin", new string('a', 64))))
        {
        }

        public FakeGitHubPluginPackageSource(
            Func<string, CancellationToken, Task<DownloadedPluginPackage>> download)
        {
            _download = download;
        }

        public Task<DownloadedPluginPackage> DownloadAsync(string repository, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            Repository = repository;
            Token = token;
            return _download(repository, token);
        }

        public void Dispose() { }
    }

    internal sealed class FakePluginGateway : IPluginRpcGateway
    {
        private static readonly PluginRuntimeManifest Manifest = new(
            "vibetable.plugin-manifest.v2", "com.acme.clean", "1.0.0",
            new Dictionary<string, string> { ["en-US"] = "Clean" },
            new Dictionary<string, string>(),
            JsonDocument.Parse("{\"pluginApi\":\"3.x\"}").RootElement.Clone(),
            JsonDocument.Parse("{}").RootElement.Clone(),
            [], JsonDocument.Parse("{}").RootElement.Clone());
        public static readonly PluginRuntimeSnapshot DefaultSnapshot = new(
            "project-1", "com.acme.clean", "1.0.0", "sha256:" + new string('a', 64),
            "package", "package.vtplugin", Manifest,
            new Dictionary<string, IReadOnlyDictionary<string, JsonElement>>(),
            "enabled", null, 1, InstallationId: "record-clean");
        private static readonly PluginRuntimeTaskSnapshot Task = new(
            "task-1", "run-1", "com.acme.clean", "1.0.0", "clean", "project-1",
            null, 0, PluginRisk.Read, "queued", false, null, null, null);

        public int ListCalls { get; private set; }
        public PluginInspectInstallExecutionParams? InspectRequest { get; private set; }
        public PluginRuntimeManifest? InspectionManifest { get; set; }
        /// <summary>Forces a foreign plan-id echo to simulate a misbehaving backend.</summary>
        public Queue<string> EchoOverridePlanIds { get; } = new();
        public Queue<TaskCompletionSource<PluginRuntimeInstallPlan>> PendingInspections { get; } = new();
        public TaskCompletionSource InspectStarted { get; } = new(
            TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource StartCalled { get; } = new(
            TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<PluginRuntimeTaskSnapshot>? PendingStart { get; set; }
        public PluginCommitInstallExecutionParams? CommitRequest { get; private set; }
        public TaskCompletionSource CommitStarted { get; } = new(
            TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<PluginRuntimeSnapshot>? PendingCommit { get; set; }
        public TaskCompletionSource<PluginRuntimeSnapshot>? PendingSetEnabled { get; set; }
        public PluginSetEnabledExecutionParams? SetEnabledRequest { get; private set; }
        public CancellationToken CommitToken { get; private set; }
        public PluginUpgradeExecutionParams? UpgradeRequest { get; private set; }
        public TaskCompletionSource UpgradeStarted { get; } = new(
            TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<PluginRuntimeSnapshot>? PendingUpgrade { get; set; }
        public CancellationToken UpgradeToken { get; private set; }
        public PluginRuntimeSnapshot CatalogSnapshot { get; set; } = DefaultSnapshot;
        public PluginRuntimeTaskSnapshot? StartResult { get; set; }
        public PluginRuntimeTaskSnapshot LastStarted { get; private set; } = Task;
        public int CancelTaskCalls { get; private set; }
        public int ResolveInteractionCalls { get; private set; }
        public bool FailInteractionResolve { get; init; }
        public Func<PluginResolveInteractionParams, Task<PluginRuntimeInteractionResolveResult>>? InteractionResolveHandler { get; init; }
        public Exception? CommitFailure { get; init; }
        public TaskCompletionSource<(string RequestId, string? SelectedPath)> FileResolution { get; } = new(
            TaskCreationOptions.RunContinuationsAsynchronously);
        private Action<PluginEventEnvelope>? _catalogChanged;
        private Action<PluginEventEnvelope>? _taskChanged;
        private Action<PluginEventEnvelope>? _interactionRequested;
        private Action<PluginEventEnvelope>? _fileRequested;
        public event Action<PluginEventEnvelope>? CatalogChanged
        {
            add => _catalogChanged += value;
            remove => _catalogChanged -= value;
        }
        public event Action<PluginEventEnvelope>? TaskChanged
        {
            add => _taskChanged += value;
            remove => _taskChanged -= value;
        }
        public event Action<PluginEventEnvelope>? InteractionRequested
        {
            add => _interactionRequested += value;
            remove => _interactionRequested -= value;
        }
        public event Action<PluginEventEnvelope>? FileRequested
        {
            add => _fileRequested += value;
            remove => _fileRequested -= value;
        }
        public event Action? Terminated
        {
            add => _terminated += value;
            remove => _terminated -= value;
        }
        private Action? _terminated;

        public void RaiseTerminated() => _terminated?.Invoke();

        public void RaiseCatalogChanged()
        {
            _catalogChanged?.Invoke(new PluginEventEnvelope(
                PluginContractVersions.Event,
                "plugin.catalog.changed",
                "project-1",
                CatalogSnapshot.PluginId,
                CatalogSnapshot.Revision,
                JsonSerializer.SerializeToElement(CatalogSnapshot)));
        }

        public void RaiseTaskChanged(PluginRuntimeTaskSnapshot snapshot, int revision = 1)
        {
            _taskChanged?.Invoke(new PluginEventEnvelope(
                PluginContractVersions.Event,
                "plugin.task.changed",
                snapshot.ProjectKey,
                snapshot.TaskId,
                revision,
                JsonSerializer.SerializeToElement(snapshot)));
        }

        public void RaiseInteractionRequested(string runId)
        {
            var interaction = new PluginRuntimeInteractionSnapshot(
                runId, "project-1", "com.acme.clean", "clean", "desktop-host",
                null, new PluginRuntimePendingConfirmation(
                    "interaction-1", PluginRisk.Write, "确认", 
                    new PluginRuntimeConfirmationPreview([], [], 1, []), 1_800_000_000),
                false);
            _interactionRequested?.Invoke(new PluginEventEnvelope(
                PluginContractVersions.Event,
                "plugin.interaction.requested",
                "project-1",
                runId,
                1,
                JsonSerializer.SerializeToElement(interaction)));
        }

        public void RaiseFileRequested()
        {
            var request = new PluginRuntimeFileRequest(
                "file-1", LastStarted.RunId, "project-1", CatalogSnapshot.PluginId,
                LastStarted.ActionId, "write", [], "plugin-output.csv", "text/csv", 1_800_000_000);
            _fileRequested?.Invoke(new PluginEventEnvelope(
                PluginContractVersions.Event,
                "plugin.file.requested",
                "project-1",
                request.RequestId,
                1,
                JsonSerializer.SerializeToElement(request)));
        }

        public Task<PluginRuntimeSnapshot[]> ListCatalogAsync(
            PluginCatalogListParams request, CancellationToken token)
        {
            ListCalls++;
            return System.Threading.Tasks.Task.FromResult(new[] { CatalogSnapshot });
        }
        public Task<PluginRuntimeAuditEvent[]> ListAuditAsync(PluginAuditListParams request, CancellationToken token)
            => System.Threading.Tasks.Task.FromResult(Array.Empty<PluginRuntimeAuditEvent>());
        public Task<PluginRuntimeAuditEvent[]> ListPendingCleanupAsync(PluginCatalogListParams request, CancellationToken token)
            => System.Threading.Tasks.Task.FromResult(Array.Empty<PluginRuntimeAuditEvent>());

        public Task<PluginRuntimeInstallPlan> InspectInstallAsync(
            PluginInspectInstallExecutionParams request,
            CancellationToken token)
        {
            InspectRequest = request;
            InspectStarted.TrySetResult();
            if (PendingInspections.TryDequeue(out TaskCompletionSource<PluginRuntimeInstallPlan>? pending))
            {
                return pending.Task;
            }
            // The backend echoes the host-generated identity unless the test
            // explicitly forces a foreign one.
            string planId = EchoOverridePlanIds.TryDequeue(out string? forcedPlanId)
                ? forcedPlanId
                : request.PlanId;
            return System.Threading.Tasks.Task.FromResult(InstallPlan(
                planId, request.ProjectKey, request.ProjectRevision) with { Manifest = InspectionManifest ?? Manifest });
        }

        public static PluginRuntimeInstallPlan InstallPlan(
            string planId,
            string projectKey,
            string projectRevision) => new(
                planId, projectKey, projectRevision, "package", "package.vtplugin",
                DefaultSnapshot.PackageHash, Manifest,
                new Dictionary<string, IReadOnlyDictionary<string, JsonElement>>());
        public Task<PluginRuntimeSnapshot> CommitInstallAsync(
            PluginCommitInstallExecutionParams request,
            CancellationToken token)
        {
            CommitRequest = request;
            CommitToken = token;
            CommitStarted.TrySetResult();
            if (PendingCommit is not null) return PendingCommit.Task;
            return CommitFailure is null
                ? System.Threading.Tasks.Task.FromResult(CatalogSnapshot)
                : System.Threading.Tasks.Task.FromException<PluginRuntimeSnapshot>(CommitFailure);
        }
        public Func<PluginSetEnabledExecutionParams, CancellationToken, Task<PluginRuntimeSnapshot>>? SetEnabledHandler { get; set; }
        public Task<PluginRuntimeSnapshot> SetEnabledExecutionAsync(PluginSetEnabledExecutionParams request, CancellationToken token)
        {
            SetEnabledRequest = request;
            return SetEnabledHandler?.Invoke(request, token)
                ?? PendingSetEnabled?.Task ?? System.Threading.Tasks.Task.FromResult(CatalogSnapshot);
        }
        public Task<PluginRuntimeSnapshot> UpgradeAsync(
            PluginUpgradeExecutionParams request,
            CancellationToken token)
        {
            UpgradeRequest = request;
            UpgradeToken = token;
            UpgradeStarted.TrySetResult();
            return PendingUpgrade?.Task
                ?? System.Threading.Tasks.Task.FromResult(CatalogSnapshot);
        }
        public Task<PluginRuntimeSnapshot> RollbackAsync(PluginRollbackParams request, CancellationToken token)
            => System.Threading.Tasks.Task.FromResult(CatalogSnapshot);
        public PluginUninstallParams? UninstallRequest { get; private set; }
        public TaskCompletionSource<PluginRuntimeUninstallResult>? PendingUninstall { get; set; }
        public Task<PluginRuntimeUninstallResult> UninstallAsync(PluginUninstallParams request, CancellationToken token)
        {
            UninstallRequest = request;
            return PendingUninstall?.Task ?? System.Threading.Tasks.Task.FromResult(new PluginRuntimeUninstallResult(true, true));
        }
        public Task<PluginRuntimeActionAvailability> DescribeActionAsync(PluginDescribeActionParams request, CancellationToken token)
            => System.Threading.Tasks.Task.FromResult(new PluginRuntimeActionAvailability(true, []));
        public Task<PluginRuntimeTaskSnapshot> StartActionAsync(PluginStartActionParams request, CancellationToken token)
        {
            // The host generates the identity; the executor only echoes it.
            LastStarted = (StartResult ?? Task) with
            {
                TaskId = request.TaskId ?? Task.TaskId,
                RunId = request.RunId ?? Task.RunId,
            };
            StartCalled.TrySetResult();
            return PendingStart?.Task
                ?? System.Threading.Tasks.Task.FromResult(LastStarted);
        }
        public Task<bool> ResolveFileAsync(PluginRuntimeFileRequest request, string? selectedPath, CancellationToken token)
        {
            FileResolutions += 1;
            FileResolution.TrySetResult((request.RequestId, selectedPath));
            return System.Threading.Tasks.Task.FromResult(true);
        }
        public int FileResolutions { get; private set; }
        public Task<bool> CancelTaskAsync(PluginTaskParams request, CancellationToken token)
        {
            CancelTaskCalls += 1;
            return System.Threading.Tasks.Task.FromResult(true);
        }
        public Task<PluginRuntimeInteractionResolveResult> ResolveInteractionAsync(PluginResolveInteractionParams request, CancellationToken token)
        {
            ResolveInteractionCalls += 1;
            if (InteractionResolveHandler is not null) return InteractionResolveHandler(request);
            if (FailInteractionResolve) throw new IOException("synthetic legacy confirmation transport failure");
            return System.Threading.Tasks.Task.FromResult(new PluginRuntimeInteractionResolveResult("resolved", request.Decision));
        }
        public void Dispose() { }
    }
}
