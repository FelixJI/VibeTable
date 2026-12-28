using System.Net;
using System.Text;
using System.Text.Json;
using VibeTable.Contracts;
using VibeTable.Desktop.Services;
using VibeTable.Infrastructure.Backend;
using VibeTable.Infrastructure.PocketBase;
using VibeTable.Infrastructure.Rpc;
using VibeTable.Infrastructure.Workspace;

namespace VibeTable.Desktop.Tests;

[TestClass]
[DoNotParallelize]
public sealed class HostProductRpcCompositionTests
{
    [TestMethod]
    [DataRow(true)]
    [DataRow(false)]
    public async Task PreservationReplacesTheSelectedFileOnlyAfterACompleteSnapshot(bool valid)
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        var binding = fixture.Factory.CaptureHostProductRpcBinding()!;
        using var gateway = binding.CreateGateway(fixture.Leases, fixture.Http);
        var broker = gateway.EnableHostFiles();
        var session = fixture.Session;
        var scope = new WorkspaceWireScope
        {
            Scope = "workspace", WorkspaceId = session.WorkspaceId!.Value, SessionEpoch = session.SessionEpoch,
            OperationId = Guid.NewGuid(), Sequence = 1,
        };
        var sink = new FakeWebReplySink();
        string target = Path.Combine(Path.GetTempPath(), $"vibetable-preserve-{Guid.NewGuid():N}.zip");
        byte[] previous = [1, 2, 3];
        File.WriteAllBytes(target, previous);
        try
        {
            var controller = new PluginPreservationRequestController(sink, fixture.Leases, () => gateway, () => broker,
                () => PluginProjectContext.FromSession(fixture.Session), _ => null, () => target);
            fixture.Http.Result = JsonSerializer.SerializeToElement(new
            {
                contractVersion = "2.0", snapshotRevision = valid ? "9" : "changed", recordId = "",
                kind = "", itemKey = "", revision = "", chunk = "", recordDone = false,
                collectionDone = true, nextAfterRecordId = "", nextRecordOffset = 0,
            });
            await controller.DispatchAsync(new RoutedWebRequest("pluginPreservation.exportRequested", "preserve",
                JsonSerializer.SerializeToElement(new { pluginId = "sample-plugin", installationId = Guid.NewGuid(), installationRevision = 1 }),
                "{}", scope));
            var reply = sink.Replies.Single();
            Assert.AreEqual("preserve", reply.RequestId);
            if (valid)
            {
                Assert.AreEqual("pluginPreservation.exportCompleted", reply.Type, JsonSerializer.Serialize(reply.Payload));
                using var archive = System.IO.Compression.ZipFile.OpenRead(target);
                using var manifestStream = archive.GetEntry("preservation.json")!.Open();
                using var manifest = JsonDocument.Parse(manifestStream);
                Assert.AreEqual(0, manifest.RootElement.GetProperty("missingPackages").GetInt32());
                using var recordStream = archive.GetEntry("records.json")!.Open();
                using var records = JsonDocument.Parse(recordStream);
                Assert.AreEqual(0, records.RootElement.GetArrayLength());
            }
            else
            {
                Assert.AreEqual("operation.failed", reply.Type);
                Assert.AreEqual("PLUGIN_PRESERVATION_FAILED", JsonSerializer.SerializeToElement(reply.Payload).GetProperty("code").GetString());
                CollectionAssert.AreEqual(previous, File.ReadAllBytes(target));
            }
        }
        finally { File.Delete(target); }
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task ProtectionSyncWaitsForIndependentReplicaConfirmation(bool verifyReplica)
    {
        await using var fixture = await Fixture.OpenAsync(mode: WorkspaceOpenMode.Writable,
            workspaceMethods: ["snapshot.request", "replica.synchronize", "replica.status"]);
        var port = new WorkspaceProductSessionPort(fixture.Factory, fixture.Sessions, fixture.Leases);
        var protection = new SidecarWorkspaceProtectionHook(fixture.Factory, port.ReserveHostSequence);
        var id = port.CurrentSession.WorkspaceId!.Value;
        var epoch = port.CurrentSession.SessionEpoch;
        var issued = new List<(string Method, ulong Sequence)>();
        bool firstStatus = true;
        fixture.Http.WorkspaceResult = call =>
        {
            var wire = call.GetProperty("wire");
            Assert.AreEqual(id, wire.GetProperty("workspaceId").GetGuid());
            Assert.AreEqual(epoch, wire.GetProperty("sessionEpoch").GetUInt64());
            string method = call.GetProperty("method").GetString()!;
            issued.Add((method, wire.GetProperty("sequence").GetUInt64()));
            Guid operationId = wire.GetProperty("operationId").GetGuid();
            switch (method)
            {
                case "snapshot.request":
                    Assert.AreEqual("foreground", call.GetProperty("params").GetProperty("urgency").GetString());
                    return JsonSerializer.SerializeToElement(new { state = "ready", operationId, snapshotId = Guid.NewGuid(), mutationRevision = 36 });
                case "replica.synchronize":
                    return JsonSerializer.SerializeToElement(new { state = "queued", operationId });
                case "replica.status":
                    bool pending = firstStatus;
                    firstStatus = false;
                    return JsonSerializer.SerializeToElement(new
                    {
                        coordinationStrength = "advisory", syncState = pending ? "pending" : verifyReplica ? "replicated" : "failed",
                        pendingSync = pending,
                    });
                default:
                    throw new AssertFailedException("Unexpected protection operation " + method);
            }
        };

        if (verifyReplica)
        {
            ulong revision = await protection.ProtectAndSynchronizeAsync(id, epoch, "storage-maintenance", CancellationToken.None);
            Assert.AreEqual(36UL, revision);
        }
        else
        {
            var error = await Assert.ThrowsExactlyAsync<WorkspaceRegistryException>(() =>
                protection.ProtectAndSynchronizeAsync(id, epoch, "storage-maintenance", CancellationToken.None));
            Assert.AreEqual("workspace.replica_sync_failed", error.Code);
        }

        CollectionAssert.AreEqual(new[] { "snapshot.request", "replica.synchronize", "replica.status", "replica.status" },
            issued.Select(call => call.Method).ToArray());
        CollectionAssert.AreEqual(issued.Select(call => call.Sequence).Distinct().Order().ToArray(),
            issued.Select(call => call.Sequence).ToArray());
        await port.CloseAsync("done", CancellationToken.None);
        Assert.IsNull(port.CurrentSession.WorkspaceId);
    }

    [TestMethod]
    [DataRow(true)]
    [DataRow(false)]
    public async Task MaintenanceRestartReopensTheSameWorkspaceAndRetiresItsPreviousGateway(bool restored)
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        var port = new WorkspaceProductSessionPort(fixture.Factory, fixture.Sessions, fixture.Leases);
        var original = port.CurrentSession;
        var id = original.WorkspaceId!.Value;
        var previous = fixture.Factory.CaptureHostProductRpcBinding()!;
        using var retiredGateway = previous.CreateGateway(fixture.Leases, fixture.Http);
        var reopened = restored
            ? await port.RestartAfterRestoreAsync(id, original.SessionEpoch, CancellationToken.None)
            : await port.RestartAfterHostMaintenanceAsync(id, original.SessionEpoch, CancellationToken.None);

        Assert.AreEqual(id, reopened.WorkspaceId);
        Assert.AreEqual(original.OpenMode, reopened.OpenMode);
        Assert.IsTrue(reopened.SessionEpoch > original.SessionEpoch);
        await Assert.ThrowsExactlyAsync<BackendUnavailableException>(() =>
            retiredGateway.ListTablesAsync(Json("{}"), CancellationToken.None));
        var stale = await Assert.ThrowsExactlyAsync<WorkspaceRegistryException>(() =>
            port.RestartAfterRestoreAsync(id, original.SessionEpoch, CancellationToken.None));
        Assert.AreEqual("workspace.session_stale", stale.Code);
        using var current = fixture.Factory.CaptureHostProductRpcBinding()!.CreateGateway(fixture.Leases, fixture.Http);
        var listed = await current.ListTablesAsync(Json("{}"), CancellationToken.None);
        Assert.AreEqual("orders", listed.GetProperty("tables")[0].GetString());
    }

    [TestMethod]
    public async Task RestartedSidecarRebindsProductRpcBeforeAnnouncingRecovery()
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        var binding = new ControlledSidecarBinding();
        using var lifecycle = new ProductSidecarGatewayLifecycle(fixture.Factory, binding,
            snapshot => new ProductSidecarHttpGateway(snapshot.Context, snapshot.Identity, snapshot.Registrations, fixture.Http));
        fixture.Factory.RegisterProductSidecarGatewayLifecycle(lifecycle);
        var original = fixture.Factory.CaptureProductSidecarGeneration()!;
        Assert.IsTrue(await lifecycle.TryReplaceAsync(original, CancellationToken.None));
        var old = binding.Current;
        Assert.IsNotNull(old);
        var ready = new TaskCompletionSource<IProductSidecarRpcForwarder?>(TaskCreationOptions.RunContinuationsAsynchronously);
        fixture.Factory.RecoveryFailed += error => ready.TrySetException(error);
        fixture.Factory.ClientReady += () => ready.TrySetResult(binding.Current);

        await fixture.Sidecar.StopAsync(CancellationToken.None);
        Assert.IsNull(binding.Current);
        await fixture.Sidecar.StartAsync(CancellationToken.None);
        var replacement = await ready.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.IsNotNull(replacement);
        Assert.AreNotSame(old, replacement);
        Assert.IsFalse(lifecycle.Clear(original));
        Assert.AreSame(replacement, binding.Current);
        var current = fixture.Factory.CaptureHostProductRpcBinding()!;
        using var gateway = current.CreateGateway(fixture.Leases, fixture.Http);
        var catalog = await gateway.ListTablesAsync(Json("{}"), CancellationToken.None);
        Assert.AreEqual("orders", catalog.GetProperty("tables")[0].GetString());
    }

    [TestMethod]
    public async Task RealtimeAndFreshCatalogUseGoWhileTheActualPythonSupervisorIsStopped()
    {
        await using var fixture = await Fixture.OpenAsync();
        await fixture.Backend.StopAsync(CancellationToken.None);
        Assert.IsNull(fixture.Backend.Client);
        fixture.Http.Result = Json("""{"tables":[{"tableId":"orders","kind":"base","displayName":"Orders"}]}""");
        using var source = new TestSseStream(Encoding.UTF8.GetBytes(
            "id: rt:0\nevent: realtime.recovered\ndata: {\"contractVersion\":\"2.0\",\"topic\":\"realtime.recovered\",\"activeFormulaTasks\":[],\"terminalNotifications\":[]}\n\n"),
            blockAtEnd: true);
        fixture.Http.RealtimeSource = source;
        var posted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var topics = new List<string>();
        var delivery = new ProductRealtimeDelivery((action, _) => { action(); return Task.CompletedTask; },
            () => true, (topic, _) =>
            {
                topics.Add(topic);
                if (topic == "realtime.recovered") posted.TrySetResult();
            });
        await using var owner = new ProductRealtimeSession(fixture.Factory,
            fixture.Factory.CaptureProductSidecarGeneration, fixture.Sessions,
            fixture.Leases, delivery, _ => { }, code => posted.TrySetException(new InvalidOperationException(code)), fixture.Http);
        delivery.SetReady(RendererReadyPhase.Business);
        await posted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.AreEqual(BackendState.Stopped, fixture.Backend.State);
        CollectionAssert.AreEqual(new[] { "database.collectionsChanged", "realtime.recovered" }, topics);
        Assert.AreEqual(1, fixture.Http.ProductCalls);
    }

    [TestMethod]
    public async Task StoppedPythonKeepsGoPasteBindingButRejectsPythonAndRetiredSidecar()
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        HostProductRpcBinding original = fixture.Factory.CaptureHostProductRpcBinding()!;
        using var beforeStop = original.CreateGateway(fixture.Leases, fixture.Http);
        await fixture.Backend.StopAsync(CancellationToken.None);
        HostProductRpcBinding current = fixture.Factory.CaptureHostProductRpcBinding()!;
        Assert.IsNull(current.Client);
        using var afterStop = current.CreateGateway(fixture.Leases, fixture.Http);

        fixture.Http.Result = Json("""
            {"collection":"orders","schemaRevision":"schema_1","capabilityHash":"schema_1","summary":{"updateRows":0,"insertRows":1,"skipRows":0,"errorCount":0,"warningCount":0},"rows":[{"kind":"insert","targetRowKey":null,"expectedDateUpdated":null,"changes":{"name":{"before":null,"after":"示例"}},"diagnostics":[]}],"diagnostics":[],"token":{"token":"opaque-plan","expiresAt":123456,"consumed":false},"overflow":false}
            """);
        PastePlan plan = await afterStop.PreviewPasteAsync(
            new PreviewPasteRpcParams("orders", "schema_1", new Dictionary<string, object?>(),
                new PasteStartCell(null, "name"),
                new IReadOnlyList<PasteCell>[] { new[] { new PasteCell(0, 0, "name", "示例", null) } }),
            CancellationToken.None);
        Assert.AreEqual("opaque-plan", plan.Token.Token);
        fixture.Http.Result = Json("""
            {"collection":"orders","outcome":"committed","createdRowKeys":["row1"],"updatedRowKeys":[],"skippedRowKeys":[],"conflicts":[],"requestId":"apply-1"}
            """);
        ApplyPasteResult applied = await beforeStop.ApplyPasteAsync(
            new ApplyPasteRpcParams("orders", plan.Token.Token, "apply-1"), CancellationToken.None);
        Assert.AreEqual("committed", applied.Outcome);
        await Assert.ThrowsExactlyAsync<KeyNotFoundException>(() =>
            afterStop.GetTaskStatusAsync(Json("""{"taskId":"missing"}"""), CancellationToken.None));
        JsonElement grant = await afterStop.RegisterExportTargetAsync(JsonSerializer.SerializeToElement(
            new { path = Path.Combine(Path.GetTempPath(), "lazy-export.csv") }), CancellationToken.None);
        Assert.IsTrue(grant.TryGetProperty("grantId", out _));
        Assert.AreEqual(BackendState.Stopped, fixture.Backend.State);
        Assert.AreEqual(2, fixture.Http.ProductCalls);

        await fixture.Sidecar.StopAsync(CancellationToken.None);
        await Assert.ThrowsExactlyAsync<BackendUnavailableException>(() =>
            beforeStop.ApplyPasteAsync(
                new ApplyPasteRpcParams("orders", plan.Token.Token, "apply-2"), CancellationToken.None));
        Assert.AreEqual(2, fixture.Http.ProductCalls);
    }

    [TestMethod]
    public async Task PluginAuditPageAdmittedThroughTheRealHostGatewaySeam()
    {
        // The default generated policy is required: plugin.listAuditPage must
        // resolve to the Go sidecar route exactly like production.
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        HostProductRpcBinding binding = fixture.Factory.CaptureHostProductRpcBinding()!;
        using var gateway = binding.CreateGateway(fixture.Leases, fixture.Http);
        string projectKey = $"local:{fixture.Session.WorkspaceId:N}";
        fixture.Http.Result = Json("""
            {"events":[{"eventId":"audit-1","startedAt":"2026-11-07T19:05:58Z","eventType":"install","outcome":"succeeded","runId":null,"packageHash":"sha256:0","durationMs":0,"metadataLimited":false}],"nextCursor":null}
            """);

        JsonElement page = await gateway.InvokePluginCatalogAsync(
            "plugin.listAuditPage",
            JsonSerializer.SerializeToElement(new
            {
                projectKey,
                pluginId = "com.acme.clean",
                cursor = (string?)null,
            }),
            CancellationToken.None);

        // The call travelled the real Host invoker seam — one Product HTTP
        // forward of the exact catalog method and params, not a fake dispatcher.
        Assert.AreEqual(1, fixture.Http.ProductCalls);
        Assert.AreEqual("plugin.listAuditPage", fixture.Http.LastProductMethod);
        Assert.AreEqual(projectKey, fixture.Http.LastProductParams!.Value.GetProperty("projectKey").GetString());
        Assert.AreEqual("audit-1", page.GetProperty("events")[0].GetProperty("eventId").GetString());
        Assert.IsFalse(page.GetProperty("events")[0].GetProperty("metadataLimited").GetBoolean());
        Assert.AreEqual(JsonValueKind.Null, page.GetProperty("nextCursor").ValueKind);

        // The closed whitelist keeps rejecting unknown catalog methods before
        // any transport write.
        await Assert.ThrowsExactlyAsync<ArgumentException>(async () =>
            await gateway.InvokePluginCatalogAsync(
                "plugin.listAuditPages",
                Json("{}"),
                CancellationToken.None));
        Assert.AreEqual(1, fixture.Http.ProductCalls);
    }

    [TestMethod]
    public async Task LazyTableGatewayKeepsGoPasteAfterPythonStops()
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        using var lazy = new LazyProductTableGateway(fixture.Leases, fixture.Http);
        lazy.Bind(fixture.Factory.CaptureHostProductRpcBinding()!);
        await fixture.Backend.StopAsync(CancellationToken.None);
        lazy.Bind(fixture.Factory.CaptureHostProductRpcBinding()!);
        fixture.Http.Result = Json("""
            {"collection":"orders","schemaRevision":"schema_1","capabilityHash":"schema_1","summary":{"updateRows":0,"insertRows":1,"skipRows":0,"errorCount":0,"warningCount":0},"rows":[{"kind":"insert","targetRowKey":null,"expectedDateUpdated":null,"changes":{"name":{"before":null,"after":"示例"}},"diagnostics":[]}],"diagnostics":[],"token":{"token":"opaque-plan","expiresAt":123456,"consumed":false},"overflow":false}
            """);
        PastePlan plan = await lazy.PreviewPasteAsync("orders", "schema_1",
            new Dictionary<string, object?>(), new PasteStartCell(null, "name"),
            new IReadOnlyList<PasteCell>[] { new[] { new PasteCell(0, 0, "name", "示例", null) } },
            CancellationToken.None);
        Assert.AreEqual("opaque-plan", plan.Token.Token);
        Assert.AreEqual(1, fixture.Http.ProductCalls);
    }

    [TestMethod]
    [DataRow(true)]
    [DataRow(false)]
    public async Task SheetUsesTheRealWorkerAndReleasesTheGrantEvenOnRejection(bool valid)
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        fixture.BackendOptions.Arguments = "run --frozen --no-sync python -m backend";
        var binding = fixture.Factory.CaptureHostProductRpcBinding()!;
        using var gateway = binding.CreateGateway(fixture.Leases, fixture.Http);
        var files = gateway.EnableHostFiles();
        string path = fixture.SheetPath;
        File.WriteAllText(path, valid ? "编号,金额\r\n0012,0\r\n" : "编号,金额\r\n0012\r\n");
        var grant = await gateway.RegisterImportSourceAsync(
            JsonSerializer.SerializeToElement(new { path }), CancellationToken.None);
        string id = grant.GetProperty("grantId").GetString()!;

        if (valid)
        {
            using var sheet = await binding.OpenSheetAsync(fixture.Leases, id, CancellationToken.None);
            Assert.IsNotNull(sheet);
            Assert.AreEqual("交接清单.csv", sheet.Name);
            Assert.AreEqual("交接清单", sheet.Tables.Single().Name);
            CollectionAssert.AreEqual(new[] { "0012", "0" }, sheet.Sample!.Rows.Single());
        }
        else
        {
            var error = await Assert.ThrowsExactlyAsync<RpcRemoteException>(() =>
                binding.OpenSheetAsync(fixture.Leases, id, CancellationToken.None));
            StringAssert.Contains(LocalSheetSource.DescribeError(error), "第 2 行与首行的列数不一致");
        }
        Assert.AreEqual(0, fixture.Http.ProductCalls);
        await Assert.ThrowsExactlyAsync<HostPathGrantException>(() =>
            files.DescribeAsync(id, CancellationToken.None));
    }

    [TestMethod]
    public async Task SheetCannotConsumeAnExistingImportOrReuseThePickerDuringCancellation()
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        var binding = fixture.Factory.CaptureHostProductRpcBinding()!;
        using var gateway = binding.CreateGateway(fixture.Leases, fixture.Http);
        var files = gateway.EnableHostFiles();
        File.WriteAllText(fixture.SheetPath, "编号\r\n0012");
        var grant = await files.IssueAsync(fixture.SheetPath, false, null, CancellationToken.None);
        string grantId = grant.GetProperty("grantId").GetString()!;
        var reservation = await files.HandleAsync("reserveImport",
            JsonSerializer.SerializeToElement(new { grantId, token = "current-table" }), CancellationToken.None);
        await Assert.ThrowsExactlyAsync<HostPathGrantException>(() =>
            binding.OpenSheetAsync(fixture.Leases, grantId, CancellationToken.None));
        string reservationId = reservation.GetProperty("reservationId").GetString()!;
        await files.HandleAsync("settleImport",
            JsonSerializer.SerializeToElement(new { reservationId, outcome = "released" }), CancellationToken.None);

        fixture.BackendOptions.Environment["__VIBETABLE_HANDSHAKE_DELAY_SECONDS"] = "30";
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        fixture.Backend.StateChanged += (_, state) =>
        {
            if (state == BackendState.Starting) started.TrySetResult();
        };
        using var cancellation = new CancellationTokenSource();
        var pending = binding.OpenSheetAsync(fixture.Leases, grantId, cancellation.Token);
        try
        {
            await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await Assert.ThrowsExactlyAsync<HostPathGrantException>(() =>
                files.DescribeAsync(grantId, CancellationToken.None));
        }
        finally { cancellation.Cancel(); }
        await Assert.ThrowsAsync<OperationCanceledException>(() => pending.WaitAsync(TimeSpan.FromSeconds(5)));
        await Assert.ThrowsExactlyAsync<HostPathGrantException>(() =>
            files.DescribeAsync(grantId, CancellationToken.None));
    }

    [TestMethod]
    public async Task GrantSurvivesFirstAttachAndGatewayDisposeButNeverAClientRetirement()
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        HostProductRpcBinding binding = fixture.Factory.CaptureHostProductRpcBinding()!;
        Assert.IsNull(binding.Client);
        using var first = binding.CreateGateway(fixture.Leases, fixture.Http);
        HostSessionFileBroker files = first.EnableHostFiles();
        string path = Path.Combine(Path.GetTempPath(), "lazy-export.csv");
        JsonElement grant = await first.RegisterExportTargetAsync(
            JsonSerializer.SerializeToElement(new { path }), CancellationToken.None);
        string id = grant.GetProperty("grantId").GetString()!;
        first.Dispose();
        using var second = binding.CreateGateway(fixture.Leases, fixture.Http);
        Assert.AreSame(files, second.EnableHostFiles());
        JsonRpcClient client = await binding.EnsurePythonClientAsync(fixture.Leases, CancellationToken.None);
        Assert.AreSame(files, second.EnableHostFiles());
        Assert.AreEqual(id, (await files.DescribeAsync(id, CancellationToken.None)).GetProperty("grantId").GetString());
        Assert.IsTrue(binding.Matches(fixture.Factory.CaptureHostProductRpcBinding()!));
        await fixture.Backend.StopAsync(CancellationToken.None);
        JsonRpcClient replacement = await binding.EnsurePythonClientAsync(fixture.Leases, CancellationToken.None);
        Assert.AreNotSame(client, replacement);
        Assert.AreNotSame(files, second.EnableHostFiles());
        await Assert.ThrowsExactlyAsync<HostPathGrantException>(() =>
            second.EnableHostFiles().DescribeAsync(id, CancellationToken.None));
        Assert.AreEqual(0, fixture.Http.ProductCalls);
    }

    [TestMethod]
    public async Task FirstDataIoAndPluginWaitShareClientWithoutChangingGoGateway()
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        fixture.BackendOptions.Environment["__VIBETABLE_HANDSHAKE_DELAY_SECONDS"] = "0.2";
        HostProductRpcBinding binding = fixture.Factory.CaptureHostProductRpcBinding()!;
        using var lazy = new LazyProductTableGateway(fixture.Leases, fixture.Http);
        int changed = 0;
        lazy.BindingChanged += () => changed++;
        lazy.Bind(binding);
        using var gateway = binding.CreateGateway(fixture.Leases, fixture.Http);
        Task data = Assert.ThrowsExactlyAsync<RpcRemoteException>(() => gateway.PreviewImportAsync(
            Json("""{"collection":"orders","grantId":"unused","schemaRevision":"schema_1"}"""), CancellationToken.None));
        Task<JsonRpcClient> plugin = binding.EnsurePythonClientAsync(fixture.Leases, CancellationToken.None);
        Task<JsonRpcClient> another = binding.EnsurePythonClientAsync(fixture.Leases, CancellationToken.None);
        await Task.WhenAll(data, plugin, another);
        Assert.AreSame(await plugin, await another);
        Assert.AreSame(await plugin, fixture.Backend.Client);
        lazy.Bind(fixture.Factory.CaptureHostProductRpcBinding()!);
        Assert.AreEqual(1, changed);
        Assert.AreEqual(0, fixture.Http.ProductCalls);
    }

    [TestMethod]
    public async Task DelayedStartingNotificationCannotRetireTheAttachedClientOrTask()
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        using var release = new ManualResetEventSlim();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var delivered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        fixture.BeforeBackendState = state =>
        {
            if (state != BackendState.Starting) return;
            entered.TrySetResult();
            Assert.IsTrue(release.Wait(TimeSpan.FromSeconds(5)));
        };
        fixture.Backend.StateChanged += (_, state) =>
        {
            if (state == BackendState.Starting) delivered.TrySetResult();
        };
        HostProductRpcBinding binding = fixture.Factory.CaptureHostProductRpcBinding()!;
        ProductSidecarGenerationSnapshot snapshot = fixture.Factory.CaptureProductSidecarGeneration()!;
        Task<JsonRpcClient> starting = binding.EnsurePythonClientAsync(fixture.Leases, CancellationToken.None);
        try
        {
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            JsonRpcClient client = await starting.WaitAsync(TimeSpan.FromSeconds(5));
            var tasks = ((ProductionWorkspaceRuntime)snapshot.RuntimeAuthority).DataIoTasks;
            string id = tasks.Admit(client, snapshot.Identity, "data.import").TaskId;
            release.Set();
            await delivered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.AreSame(client, tasks.CurrentClient);
            Assert.AreEqual("queued", tasks.Status(id).GetProperty("state").GetString());
        }
        finally { release.Set(); }
    }

    [TestMethod]
    public async Task ClosingWorkspaceCancelsLazyHandshakeAndJoinsTheActualChild()
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        fixture.BackendOptions.Environment["__VIBETABLE_HANDSHAKE_DELAY_SECONDS"] = "30";
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        fixture.Backend.StateChanged += (_, state) =>
        {
            if (state == BackendState.Starting) entered.TrySetResult();
        };
        Task<JsonRpcClient> starting = fixture.Factory.CaptureHostProductRpcBinding()!
            .EnsurePythonClientAsync(fixture.Leases, CancellationToken.None);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Task closing = fixture.CloseAsync();
        await Assert.ThrowsAsync<OperationCanceledException>(() => starting.WaitAsync(TimeSpan.FromSeconds(5)));
        await closing.WaitAsync(TimeSpan.FromSeconds(5));
        // The supervisor deliberately preserves Faulted after a failed handshake.
        Assert.AreEqual(BackendState.Faulted, fixture.Backend.State);
        Assert.IsNull(fixture.Backend.Client);
        Assert.IsTrue(fixture.Backend.HasExited);
        Assert.IsNull(fixture.Factory.CaptureHostProductRpcBinding());
    }

    [TestMethod]
    public async Task PreSpawnFailureLeavesGoAvailableAndOnlyANewRequestStartsPython()
    {
        int starts = 0;
        await using var fixture = await Fixture.OpenAsync(beforePythonStart: () =>
        {
            if (++starts == 1) throw new IOException("test pre-spawn failure");
        });
        HostProductRpcBinding binding = fixture.Factory.CaptureHostProductRpcBinding()!;
        WorkspaceSessionV2 original = fixture.Session;
        await Assert.ThrowsExactlyAsync<IOException>(() =>
            binding.EnsurePythonClientAsync(fixture.Leases, CancellationToken.None));
        Assert.AreEqual(1, starts);
        Assert.IsNull(fixture.Backend.Client);
        using var gateway = binding.CreateGateway(fixture.Leases, fixture.Http);
        Assert.AreEqual("orders", (await gateway.ListTablesAsync(Json("{}"), CancellationToken.None))
            .GetProperty("tables")[0].GetString());
        Assert.AreEqual(original.WorkspaceId, fixture.Session.WorkspaceId);
        Assert.AreEqual(original.SessionEpoch, fixture.Session.SessionEpoch);
        JsonRpcClient client = await binding.EnsurePythonClientAsync(fixture.Leases, CancellationToken.None);
        Assert.AreSame(client, fixture.Backend.Client);
        Assert.AreEqual(2, starts);
    }

    [TestMethod]
    [DataRow(false), DataRow(true)]
    public async Task ProtectionRollbackRetiresReadyPythonAndNextExecutionReattaches(bool cancelProtection)
    {
        int starts = 0;
        var protection = new ControlledProtectionHook();
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false,
            beforePythonStart: () => starts++, protection: protection, mode: WorkspaceOpenMode.Writable);
        WorkspaceSessionV2 session = fixture.Session;
        HostProductRpcBinding original = fixture.Factory.CaptureHostProductRpcBinding()!;
        JsonRpcClient oldClient = await original.EnsurePythonClientAsync(fixture.Leases, CancellationToken.None);
        ProductSidecarGenerationSnapshot snapshot = fixture.Factory.CaptureProductSidecarGeneration()!;
        var tasks = ((ProductionWorkspaceRuntime)snapshot.RuntimeAuthority).DataIoTasks;
        string taskId = tasks.Admit(oldClient, snapshot.Identity, "data.import").TaskId;
        using var previousGateway = original.CreateGateway(fixture.Leases, fixture.Http);
        HostSessionFileBroker oldFiles = previousGateway.EnableHostFiles();
        JsonElement grant = await oldFiles.IssueAsync(Path.Combine(Path.GetTempPath(), "rollback-export.csv"),
            true, null, CancellationToken.None);
        string grantId = grant.GetProperty("grantId").GetString()!;
        using var cancellation = new CancellationTokenSource();
        protection.Protect = token =>
        {
            Assert.AreEqual(WorkspaceSessionPhase.Protecting, fixture.Session.Phase);
            Assert.AreEqual(BackendState.Ready, fixture.Backend.State,
                "Protection fails after request drain but before runtime ingress drain.");
            if (!cancelProtection) throw new IOException("snapshot failed");
            cancellation.Cancel();
            return Task.FromCanceled(token);
        };
        if (cancelProtection)
            await Assert.ThrowsAsync<OperationCanceledException>(() => fixture.Sessions.CloseAsync("test", cancellation.Token));
        else
            await Assert.ThrowsExactlyAsync<IOException>(() => fixture.Sessions.CloseAsync("test", cancellation.Token));
        protection.Protect = _ => Task.CompletedTask;
        Assert.AreEqual(session.WorkspaceId, fixture.Session.WorkspaceId);
        Assert.AreEqual(session.SessionEpoch, fixture.Session.SessionEpoch);
        Assert.AreEqual(WorkspaceSessionPhase.Idle, fixture.Session.Phase);
        Assert.AreEqual(1, starts, "Rollback must not eagerly restart Python.");
        HostProductRpcBinding resumed = fixture.Factory.CaptureHostProductRpcBinding()!;
        using var gateway = resumed.CreateGateway(fixture.Leases, fixture.Http);
        fixture.Http.Result = Json("""{"tables":["orders"]}""");
        Assert.AreEqual("orders", (await gateway.ListTablesAsync(Json("{}"), CancellationToken.None))
            .GetProperty("tables")[0].GetString());
        Task data = Assert.ThrowsExactlyAsync<RpcRemoteException>(() => gateway.PreviewImportAsync(
            Json("""{"collection":"orders","grantId":"probe","schemaRevision":"schema_1"}"""), CancellationToken.None));
        Task<JsonRpcClient> plugin = resumed.EnsurePythonClientAsync(fixture.Leases, CancellationToken.None);
        await Task.WhenAll(data, plugin);
        Assert.AreNotSame(oldClient, await plugin);
        Assert.AreEqual(2, starts);
        Assert.AreEqual("aborted", tasks.Status(taskId).GetProperty("state").GetString());
        StringAssert.Contains(tasks.Status(taskId).GetProperty("error").GetString()!, "待核实");
        Assert.AreNotSame(oldFiles, gateway.EnableHostFiles());
        await Assert.ThrowsExactlyAsync<HostPathGrantException>(() =>
            gateway.EnableHostFiles().DescribeAsync(grantId, CancellationToken.None));
    }

    private sealed class ControlledProtectionHook : IWorkspaceProtectionHook
    {
        internal Func<CancellationToken, Task> Protect { get; set; } = _ => Task.CompletedTask;
        public Task ProtectAsync(Guid workspaceId, ulong sessionEpoch, string reason, CancellationToken token)
            => Protect(token);
    }

    [TestMethod]
    public async Task BackendStopPublishesGoOnlyBindingForHostRebind()
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        await fixture.Factory.CaptureHostProductRpcBinding()!.EnsurePythonClientAsync(fixture.Leases, CancellationToken.None);
        var rebound = new TaskCompletionSource<HostProductRpcBinding>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        fixture.Factory.BindingChanged += () =>
        {
            if (fixture.Factory.CaptureHostProductRpcBinding() is { Client: null } binding)
                rebound.TrySetResult(binding);
        };
        await fixture.Backend.StopAsync(CancellationToken.None);
        HostProductRpcBinding current = await rebound.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.IsTrue(current.Matches(fixture.Factory.CaptureProductSidecarGeneration()!));
    }

    [TestMethod]
    public async Task SidecarGenerationChangeIsPublishedWithoutAReadyPythonClient()
    {
        await using var fixture = await Fixture.OpenAsync();
        long original = fixture.Factory.CaptureProductSidecarGeneration()!.SidecarGenerationId;
        var changed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ((IProductSidecarGenerationAuthority)fixture.Factory).CurrentChanged += () =>
        {
            if (fixture.Factory.CaptureProductSidecarGeneration() is { } snapshot
                && snapshot.SidecarGenerationId != original && fixture.Backend.State != BackendState.Ready)
                changed.TrySetResult();
        };
        await fixture.Backend.StopAsync(CancellationToken.None);
        await fixture.Sidecar.StopAsync(CancellationToken.None);
        await fixture.Sidecar.StartAsync(CancellationToken.None);
        await changed.Task.WaitAsync(TimeSpan.FromSeconds(5));
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task HealthReaderUsesExpectedEpochLeaseAndSelectedProductOwner(bool useTestPolicy)
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy);
        var reader = new CurrentRuntimeUpdateWorkspaceSchemaReader(fixture.Factory, fixture.Leases, fixture.Http);
        Assert.AreEqual(1, await reader.ReadTableCountAsync(fixture.Session, CancellationToken.None));
        Assert.AreEqual(fixture.Session.WorkspaceId, fixture.Http.LastWire.GetProperty("workspaceId").GetGuid());
        Assert.AreEqual(fixture.Session.SessionEpoch, fixture.Http.LastWire.GetProperty("sessionEpoch").GetUInt64());
        Assert.AreEqual(1, fixture.Http.ProductCalls);
    }

    [TestMethod]
    public async Task HealthReaderGoCallSurvivesPythonRestart()
    {
        await using var fixture = await Fixture.OpenAsync();
        var reader = new CurrentRuntimeUpdateWorkspaceSchemaReader(fixture.Factory, fixture.Leases, fixture.Http);
        fixture.Http.ReplyGate = new(TaskCreationOptions.RunContinuationsAsynchronously);
        Task<int> pending = reader.ReadTableCountAsync(fixture.Session, CancellationToken.None);
        try
        {
            await fixture.Http.RpcEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await fixture.Backend.StopAsync(CancellationToken.None);
            await fixture.Backend.StartAsync(CancellationToken.None);
        }
        finally { fixture.Http.ReplyGate.TrySetResult(); }
        Assert.AreEqual(1, await pending);
        Assert.AreEqual(1, fixture.Http.ProductCalls);
    }

    [TestMethod]
    [DataRow("workspace")]
    [DataRow("epoch")]
    [DataRow("closed")]
    [DataRow("draining")]
    public async Task HealthReaderRejectsWrongOrUnavailableEpochWithoutSending(string condition)
    {
        await using var fixture = await Fixture.OpenAsync();
        WorkspaceSessionV2 expected = fixture.Session;
        if (condition == "workspace") expected = expected with { WorkspaceId = Guid.NewGuid() };
        if (condition == "epoch") expected = expected with { SessionEpoch = expected.SessionEpoch + 1 };
        if (condition == "closed") await fixture.CloseAsync();
        if (condition == "draining")
            await fixture.Leases.DrainAsync(expected.WorkspaceId!.Value, expected.SessionEpoch, CancellationToken.None);
        try
        {
            var reader = new CurrentRuntimeUpdateWorkspaceSchemaReader(fixture.Factory, fixture.Leases, fixture.Http);
            UpdateWorkspaceHealthException error = await Assert.ThrowsExactlyAsync<UpdateWorkspaceHealthException>(
                () => reader.ReadTableCountAsync(expected, CancellationToken.None));
            Assert.AreEqual("update.workspace_probe_binding_mismatch", error.Code);
            Assert.AreEqual(0, fixture.Http.ProductCalls);
            Assert.AreEqual(0, fixture.Http.ProductHandshakes);
        }
        finally
        {
            if (condition == "draining") fixture.Leases.Resume(expected.WorkspaceId!.Value, expected.SessionEpoch);
        }
    }

    [TestMethod]
    [DataRow("null")]
    [DataRow("[]")]
    [DataRow("{}")]
    [DataRow("{\"tables\":{}}")]
    public async Task HealthReaderRetainsStrictSchemaResponseError(string response)
    {
        await using var fixture = await Fixture.OpenAsync();
        fixture.Http.Result = Json(response);
        var reader = new CurrentRuntimeUpdateWorkspaceSchemaReader(fixture.Factory, fixture.Leases, fixture.Http);
        UpdateWorkspaceHealthException error = await Assert.ThrowsExactlyAsync<UpdateWorkspaceHealthException>(
            () => reader.ReadTableCountAsync(fixture.Session, CancellationToken.None));
        Assert.AreEqual("update.workspace_probe_response_invalid", error.Code);
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task HealthReaderPreservesRemoteErrorAndCloseCancelsInflightProbe(bool useTestPolicy)
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy);
        var reader = new CurrentRuntimeUpdateWorkspaceSchemaReader(fixture.Factory, fixture.Leases, fixture.Http);
        fixture.Http.Error = true;
        RpcRemoteException error = await Assert.ThrowsExactlyAsync<RpcRemoteException>(
            () => reader.ReadTableCountAsync(fixture.Session, CancellationToken.None));
        Assert.AreEqual(-32602, error.Code);
        fixture.Http.Error = false;
        fixture.Http.RpcEntered = new(TaskCreationOptions.RunContinuationsAsynchronously);
        fixture.Http.ReplyGate = new(TaskCreationOptions.RunContinuationsAsynchronously);
        Task<int> pending = reader.ReadTableCountAsync(fixture.Session, CancellationToken.None);
        try
        {
            await fixture.Http.RpcEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Task close = fixture.CloseAsync();
            await Assert.ThrowsAsync<OperationCanceledException>(() => pending.WaitAsync(TimeSpan.FromSeconds(5)));
            await close.WaitAsync(TimeSpan.FromSeconds(5));
        }
        finally { fixture.Http.ReplyGate.TrySetResult(); }
        Assert.AreEqual(2, fixture.Http.ProductCalls);
    }

    [TestMethod]
    public async Task LazyGatewayUsesSelectedProductOwnerAndReusesTheCompleteBinding()
    {
        await using var fixture = await Fixture.OpenAsync();
        fixture.Http.Result = Json("""{"tables":[{"tableId":"orders","kind":"base","displayName":"Orders"}]}""");
        using var lazy = new LazyProductTableGateway(fixture.Leases, fixture.Http);
        lazy.Bind(fixture.Factory.CaptureHostProductRpcBinding()!);
        CollectionAssert.AreEqual(new[] { "orders" }, (await lazy.ListTablesAsync(CancellationToken.None)).Tables.ToArray());
        lazy.Bind(fixture.Factory.CaptureHostProductRpcBinding()!);
        _ = await lazy.ListTablesAsync(CancellationToken.None);
        Assert.AreEqual(1, fixture.Http.ProductHandshakes);
        lazy.Unbind();
        await Assert.ThrowsExactlyAsync<BackendUnavailableException>(() => lazy.ListTablesAsync(CancellationToken.None));
        Assert.AreEqual(2, fixture.Http.ProductCalls);
    }

    [TestMethod]
    public async Task LazyGatewayRotatesOnSameClientNewSnapshotWithoutDisposingInflightWork()
    {
        await using var fixture = await Fixture.OpenAsync();
        fixture.Http.Result = Json("""{"tables":[{"tableId":"orders","kind":"base","displayName":"Orders"}]}""");
        using var lazy = new LazyProductTableGateway(fixture.Leases, fixture.Http);
        HostProductRpcBinding old = fixture.Factory.CaptureHostProductRpcBinding()!;
        lazy.Bind(old);
        var reply = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        fixture.Http.ReplyGate = reply;
        Task<TableSummary> pending = lazy.ListTablesAsync(CancellationToken.None);
        using var releaseReady = new ManualResetEventSlim();
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        fixture.BeforeSidecarReady = () =>
        {
            ready.TrySetResult();
            Assert.IsTrue(releaseReady.Wait(TimeSpan.FromSeconds(5)));
        };
        Task? restarting = null;
        try
        {
            await fixture.Http.RpcEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await fixture.Sidecar.StopAsync(CancellationToken.None);
            restarting = Task.Run(() => fixture.Sidecar.StartAsync(CancellationToken.None));
            await ready.Task.WaitAsync(TimeSpan.FromSeconds(5));
            HostProductRpcBinding current = fixture.Factory.CaptureHostProductRpcBinding()!;
            Assert.AreSame(old.Client, current.Client);
            lazy.Bind(current);
            Assert.IsFalse(pending.IsCompleted, "Rebinding must not dispose the retired gateway.");
            fixture.Http.ReplyGate = null;
            CollectionAssert.AreEqual(new[] { "orders" }, (await lazy.ListTablesAsync(CancellationToken.None)).Tables.ToArray());
            Assert.IsFalse(pending.IsCompleted);
            reply.TrySetResult();
            await Assert.ThrowsExactlyAsync<BackendUnavailableException>(() => pending);
            Assert.AreEqual(2, fixture.Http.ProductHandshakes);
        }
        finally
        {
            reply.TrySetResult();
            releaseReady.Set();
            if (restarting is not null) await restarting.WaitAsync(TimeSpan.FromSeconds(5));
        }
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task RetiredGridNotificationCannotPublishAfterNewBindingQuerySucceeds(bool unbind)
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        using var lazy = new LazyProductTableGateway(fixture.Leases, fixture.Http);
        lazy.Bind(fixture.Factory.CaptureHostProductRpcBinding()!);
        var time = new ManualTimeProvider();
        var sink = new FakeWebReplySink();
        var coordinator = new GridStateCoordinator(lazy, notification =>
            TableNotificationPresenter.Post(sink, notification), time);
        lazy.BindingChanged += coordinator.ResetForTableChange;
        var controller = new GridRequestController(coordinator, sink);
        var reply = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        fixture.Http.ReplyGate = reply;
        Task request = controller.DispatchAsync(new RoutedWebRequest(
            "table.queryRequested", null,
            Json("""{"table":"orders","query":{"offset":0,"limit":5}}"""), string.Empty));
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));

        using var releaseReady = new ManualResetEventSlim();
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        fixture.BeforeSidecarReady = () =>
        {
            ready.TrySetResult();
            Assert.IsTrue(releaseReady.Wait(TimeSpan.FromSeconds(5)));
        };
        Task? restarting = null;
        try
        {
            await fixture.Http.RpcEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await fixture.Sidecar.StopAsync(CancellationToken.None);
            restarting = Task.Run(() => fixture.Sidecar.StartAsync(CancellationToken.None));
            await ready.Task.WaitAsync(TimeSpan.FromSeconds(5));
            HostProductRpcBinding current = fixture.Factory.CaptureHostProductRpcBinding()!;
            if (unbind) lazy.Unbind();
            else lazy.Bind(current);

            // The Product query.page route does not schedule a Coordinator query.
            fixture.Http.ReplyGate = null;
            fixture.Http.Result = Json("""{"rows":[],"offset":0,"limit":5,"filteredRows":0,"totalRows":0,"snapshot":{"schemaRevision":"schema_1","dataRevision":0}}""");
            using var product = current.CreateGateway(fixture.Leases, fixture.Http);
            JsonElement page = await product.QueryPageAsync(
                Json("""{"tableId":"orders","query":{"offset":0,"limit":5}}"""), CancellationToken.None);
            Assert.AreEqual(0, page.GetProperty("rows").GetArrayLength());
            time.Advance(TimeSpan.FromSeconds(3));
            reply.TrySetResult();
            await request.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.AreEqual(0, sink.Replies.Count,
                "A retired grid notification must not publish after the replacement binding succeeds.");
        }
        finally
        {
            reply.TrySetResult();
            releaseReady.Set();
            if (restarting is not null) await restarting.WaitAsync(TimeSpan.FromSeconds(5));
        }
    }

    [TestMethod]
    public async Task UnchangedBindingKeepsPendingGridReadAndItsRealError()
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        using var lazy = new LazyProductTableGateway(fixture.Leases, fixture.Http);
        lazy.Bind(fixture.Factory.CaptureHostProductRpcBinding()!);
        var time = new ManualTimeProvider();
        var sink = new FakeWebReplySink();
        var coordinator = new GridStateCoordinator(lazy, notification =>
            TableNotificationPresenter.Post(sink, notification), time);
        lazy.BindingChanged += coordinator.ResetForTableChange;
        var controller = new GridRequestController(coordinator, sink);
        var reply = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        fixture.Http.ReplyGate = reply;
        Task request = controller.DispatchAsync(new RoutedWebRequest(
            "table.queryRequested", null,
            Json("""{"table":"orders","query":{"offset":0,"limit":5}}"""), string.Empty));
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        await fixture.Http.RpcEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        lazy.Bind(fixture.Factory.CaptureHostProductRpcBinding()!);
        Assert.IsFalse(request.IsCompleted);
        fixture.Http.Error = true;
        reply.TrySetResult();
        await request.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.AreEqual("operation.failed", sink.Replies.Single().Type);
        Assert.AreEqual(1, fixture.Http.ProductCalls);
    }

    [TestMethod]
    public async Task QueryPageUsesDefaultGoOwnerAndPreservesProductProjection()
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        fixture.Http.Result = Json("""{"rows":[{"id":"r1","value":false}],"offset":0,"limit":5,"filteredRows":1,"totalRows":1,"snapshot":{"schemaRevision":"schema_1","dataRevision":0}}""");
        using var gateway = fixture.Factory.CaptureHostProductRpcBinding()!.CreateGateway(fixture.Leases, fixture.Http);
        JsonElement result = await gateway.QueryPageAsync(Json("""{"tableId":"orders","query":{"offset":0,"limit":5}}"""), CancellationToken.None);
        Assert.IsFalse(result.GetProperty("rows")[0].GetProperty("value").GetBoolean());
        Assert.AreEqual("schema_1", result.GetProperty("snapshot").GetProperty("schemaRevision").GetString());
        Assert.IsFalse(result.TryGetProperty("querySnapshot", out _));
        Assert.AreEqual(1, fixture.Http.ProductCalls);
        Assert.AreEqual(1, fixture.Http.ProductHandshakes);
        Assert.AreEqual(BackendState.Stopped, fixture.Backend.State);
        Assert.IsNull(fixture.Backend.Client);
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task MutationUsesDefaultGoOwnerAndPreservesReceiptAndRemoteFailure(bool apply)
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        fixture.Http.Result = Json("""{"contractVersion":"2.0","requestId":"mutation-host","extension":[null,false,"中文"]}""");
        using var gateway = fixture.Factory.CaptureHostProductRpcBinding()!.CreateGateway(fixture.Leases, fixture.Http);
        JsonElement parameters = Json("""{"requestId":"mutation-host"}""");
        Task<JsonElement> Invoke() => apply
            ? gateway.ApplyMutationAsync(parameters, CancellationToken.None)
            : gateway.PreviewMutationAsync(parameters, CancellationToken.None);
        JsonElement result = await Invoke();
        Assert.AreEqual("mutation-host", result.GetProperty("requestId").GetString());
        Assert.AreEqual("中文", result.GetProperty("extension")[2].GetString());
        Assert.AreEqual(1, fixture.Http.ProductCalls);
        Assert.AreEqual(1, fixture.Http.ProductHandshakes);
        fixture.Http.Error = true;
        RpcRemoteException error = await Assert.ThrowsExactlyAsync<RpcRemoteException>(Invoke);
        Assert.AreEqual(-32602, error.Code);
        Assert.AreEqual(2, fixture.Http.ProductCalls);
        Assert.AreEqual(1, fixture.Http.ProductHandshakes);
    }

    [TestMethod]
    public async Task ReadyFactoryCapturesPairedClientAndUsesTypedSelectedRoute()
    {
        await using var fixture = await Fixture.OpenAsync();
        HostProductRpcBinding? binding = fixture.Factory.CaptureHostProductRpcBinding(fixture.Session);
        Assert.IsNotNull(binding);
        Assert.AreSame(fixture.Backend.Client, binding.Client);
        Assert.IsTrue(binding.Matches(fixture.Factory.CaptureProductSidecarGeneration()!));
        Assert.IsTrue(binding.Matches(fixture.Factory.CaptureHostProductRpcBinding()!));
        using var gateway = binding.CreateGateway(fixture.Leases, fixture.Http);
        JsonElement result = await gateway.ListTablesAsync(Json("{}"), CancellationToken.None);
        Assert.AreEqual("orders", result.GetProperty("tables")[0].GetString());
        Assert.AreEqual(1, fixture.Http.ProductCalls);
    }

    [TestMethod]
    [DataRow("workspace")]
    [DataRow("epoch")]
    [DataRow("starting")]
    public async Task CaptureRejectsWrongSessionAndKeepsGoWhenPythonIsStarting(string condition)
    {
        await using var fixture = await Fixture.OpenAsync();
        WorkspaceSessionV2 expected = condition switch
        {
            "workspace" => fixture.Session with { WorkspaceId = Guid.NewGuid() },
            "epoch" => fixture.Session with { SessionEpoch = fixture.Session.SessionEpoch + 1 },
            _ => fixture.Session,
        };
        using var cancellation = new CancellationTokenSource();
        Task? starting = null;
        if (condition == "starting")
        {
            await fixture.Backend.StopAsync(CancellationToken.None);
            fixture.BackendOptions.Environment["__VIBETABLE_HANDSHAKE_DELAY_SECONDS"] = "30";
            starting = fixture.Backend.StartAsync(cancellation.Token);
            Assert.AreEqual(BackendState.Starting, fixture.Backend.State);
            Assert.IsNotNull(fixture.Backend.Client);
        }
        try
        {
            HostProductRpcBinding? binding = fixture.Factory.CaptureHostProductRpcBinding(expected);
            if (condition == "starting")
            {
                Assert.IsNotNull(binding);
                Assert.IsNull(binding.Client);
            }
            else
                Assert.IsNull(binding);
            Assert.AreEqual(0, fixture.Http.ProductCalls);
        }
        finally
        {
            cancellation.Cancel();
            if (starting is not null)
                await Assert.ThrowsAsync<OperationCanceledException>(() => starting.WaitAsync(TimeSpan.FromSeconds(5)));
        }
    }

    [TestMethod]
    [DataRow("before")]
    [DataRow("result")]
    [DataRow("error")]
    public async Task GoCallSurvivesPythonClientReplacementBeforeSendAndAfterReply(string phase)
    {
        await using var fixture = await Fixture.OpenAsync();
        HostProductRpcBinding old = fixture.Factory.CaptureHostProductRpcBinding()!;
        using var gateway = old.CreateGateway(fixture.Leases, fixture.Http);
        Task<JsonElement>? pending = null;
        fixture.Http.Error = phase == "error";
        if (phase != "before")
        {
            fixture.Http.ReplyGate = new(TaskCreationOptions.RunContinuationsAsynchronously);
            pending = gateway.ListTablesAsync(Json("{}"), CancellationToken.None);
        }
        try
        {
            if (pending is not null)
                await fixture.Http.RpcEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await fixture.Backend.StopAsync(CancellationToken.None);
            await fixture.Backend.StartAsync(CancellationToken.None);
        }
        finally { fixture.Http.ReplyGate?.TrySetResult(); }
        HostProductRpcBinding current = fixture.Factory.CaptureHostProductRpcBinding()!;
        Assert.IsTrue(old.Matches(current));
        Assert.AreNotSame(old.Client, current.Client);
        if (phase == "error")
            await Assert.ThrowsExactlyAsync<RpcRemoteException>(() => pending!);
        else
            Assert.AreEqual("orders", (await (pending
                ?? gateway.ListTablesAsync(Json("{}"), CancellationToken.None)))
                .GetProperty("tables")[0].GetString());
        Assert.AreEqual(1, fixture.Http.ProductCalls);
        Assert.AreEqual(1, fixture.Http.ProductHandshakes);
    }

    [TestMethod]
    [DataRow("before")]
    [DataRow("result")]
    [DataRow("error")]
    public async Task SidecarReplacementWithSamePythonClientInvalidatesCanonicalBinding(string phase)
    {
        await using var fixture = await Fixture.OpenAsync();
        HostProductRpcBinding old = fixture.Factory.CaptureHostProductRpcBinding()!;
        ProductSidecarGenerationSnapshot readySnapshot = fixture.Factory.CaptureProductSidecarGeneration()!;
        using var gateway = old.CreateGateway(fixture.Leases, fixture.Http);
        using var releaseReady = new ManualResetEventSlim();
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        fixture.BeforeSidecarReady = () =>
        {
            ready.TrySetResult();
            Assert.IsTrue(releaseReady.Wait(TimeSpan.FromSeconds(5)), "Ready observer was not released.");
        };
        fixture.Http.Error = phase == "error";
        Task<JsonElement>? pending = null;
        Task? restarting = null;
        try
        {
            if (phase != "before")
            {
                fixture.Http.ReplyGate = new(TaskCreationOptions.RunContinuationsAsynchronously);
                pending = gateway.ListTablesAsync(Json("{}"), CancellationToken.None);
                await fixture.Http.RpcEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            }
            await fixture.Sidecar.StopAsync(CancellationToken.None);
            restarting = Task.Run(() => fixture.Sidecar.StartAsync(CancellationToken.None));
            await ready.Task.WaitAsync(TimeSpan.FromSeconds(5));
            HostProductRpcBinding current = fixture.Factory.CaptureHostProductRpcBinding()!;
            Assert.AreSame(old.Client, current.Client);
            Assert.IsFalse(current.Matches(readySnapshot), "A retired handshake must not configure the replacement generation");
            Assert.IsTrue(current.Matches(fixture.Factory.CaptureProductSidecarGeneration()!));
            Assert.IsFalse(old.Matches(current));
            fixture.Http.ReplyGate?.TrySetResult();
            await Assert.ThrowsExactlyAsync<BackendUnavailableException>(() =>
                pending ?? gateway.ListTablesAsync(Json("{}"), CancellationToken.None));
            Assert.AreEqual(phase == "before" ? 0 : 1, fixture.Http.ProductCalls);
            fixture.Http.Error = false;
            using var replacement = current.CreateGateway(fixture.Leases, fixture.Http);
            Assert.AreEqual("orders", (await replacement.ListTablesAsync(Json("{}"), CancellationToken.None))
                .GetProperty("tables")[0].GetString());
        }
        finally
        {
            fixture.Http.ReplyGate?.TrySetResult();
            releaseReady.Set();
            if (restarting is not null) await restarting.WaitAsync(TimeSpan.FromSeconds(5));
        }
    }

    [TestMethod]
    public async Task ClosedRuntimeCannotCaptureOrSendFromItsOldBinding()
    {
        await using var fixture = await Fixture.OpenAsync();
        HostProductRpcBinding binding = fixture.Factory.CaptureHostProductRpcBinding()!;
        using var gateway = binding.CreateGateway(fixture.Leases, fixture.Http);
        await fixture.CloseAsync();
        Assert.IsNull(fixture.Factory.CaptureHostProductRpcBinding());
        await Assert.ThrowsExactlyAsync<BackendUnavailableException>(() =>
            gateway.ListTablesAsync(Json("{}"), CancellationToken.None));
        Assert.AreEqual(0, fixture.Http.ProductCalls);
        Assert.AreEqual(0, fixture.Http.ProductHandshakes);
    }

    [TestMethod]
    public async Task DefaultPolicySelectsGoForFileSchemaAndRowReads()
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        using var gateway = fixture.Factory.CaptureHostProductRpcBinding()!
            .CreateGateway(fixture.Leases, fixture.Http);
        JsonElement result = await gateway.ListTablesAsync(Json("{}"), CancellationToken.None);
        Assert.AreEqual("orders", result.GetProperty("tables")[0].GetString());
        fixture.Http.Result = Json("""{"attachments":[]}""");
        JsonElement files = await gateway.ListAttachmentRefsAsync(
            Json("""{"tableId":"orders","recordId":"record-1","fieldId":"files"}"""),
            CancellationToken.None);
        Assert.AreEqual(0, files.GetProperty("attachments").GetArrayLength());
        fixture.Http.Result = Json("""{"rows":[{"id":"record-1","value":false}]}""");
        JsonElement rows = await gateway.ReadRowsAsync(
            Json("""{"tableId":"orders","rowIds":["record-1"]}"""),
            CancellationToken.None);
        Assert.AreEqual("record-1", rows.GetProperty("rows")[0].GetProperty("id").GetString());
        Assert.IsFalse(rows.GetProperty("rows")[0].GetProperty("value").GetBoolean());
        fixture.Http.Error = true;
        RpcRemoteException error = await Assert.ThrowsExactlyAsync<RpcRemoteException>(() =>
            gateway.GetTableSchemaAsync(Json("""{"tableId":"orders"}"""), CancellationToken.None));
        Assert.AreEqual(-32602, error.Code);
        Assert.AreEqual(4, fixture.Http.ProductCalls);
        Assert.AreEqual(1, fixture.Http.ProductHandshakes);
    }

    [TestMethod]
    public async Task CursorWindowUsesDefaultGoOwnerForOpenAndFetch()
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        using var gateway = fixture.Factory.CaptureHostProductRpcBinding()!
            .CreateGateway(fixture.Leases, fixture.Http);
        fixture.Http.Result = Json("""{"rows":[{"id":"row-1","value":false}],"nextCursor":"opaque-next","hasMore":true,"filteredRows":2,"totalRows":2,"querySnapshot":{"table":"orders"}}""");
        JsonElement first = await gateway.OpenQueryCursorAsync(
            Json("""{"tableId":"orders","query":{"limit":1}}"""), CancellationToken.None);
        Assert.IsFalse(first.GetProperty("rows")[0].GetProperty("value").GetBoolean());
        Assert.IsTrue(first.GetProperty("hasMore").GetBoolean());
        fixture.Http.Result = Json("""{"rows":[{"id":"row-2","value":"中文"}],"nextCursor":null,"hasMore":false,"filteredRows":2,"totalRows":2,"querySnapshot":{"table":"orders"}}""");
        JsonElement second = await gateway.FetchQueryCursorAsync(
            JsonSerializer.SerializeToElement(new { cursor = first.GetProperty("nextCursor").GetString() }),
            CancellationToken.None);
        Assert.AreEqual("中文", second.GetProperty("rows")[0].GetProperty("value").GetString());
        Assert.IsFalse(second.GetProperty("hasMore").GetBoolean());
        Assert.IsTrue(second.TryGetProperty("querySnapshot", out _));
        Assert.AreEqual(2, fixture.Http.ProductCalls);
        Assert.AreEqual(1, fixture.Http.ProductHandshakes);
    }

    [TestMethod]
    public async Task DefaultSelectionOwnerUsesGoEpochAndDoesNotFallbackOnErrorOrClose()
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        using var gateway = fixture.Factory.CaptureHostProductRpcBinding()!
            .CreateGateway(fixture.Leases, fixture.Http);
        DirectoryInfo directory = new(AppContext.BaseDirectory);
        while (!File.Exists(Path.Combine(directory.FullName, "pyproject.toml")))
            directory = directory.Parent ?? throw new InvalidOperationException("Repository not found.");
        using JsonDocument oracle = JsonDocument.Parse(File.ReadAllText(Path.Combine(
            directory.FullName, "contracts", "v2", "query-selection-python-oracle.json")));
        JsonElement selection = oracle.RootElement.GetProperty("cases")[0];
        JsonElement parameters = selection.GetProperty("request").GetProperty("params");
        fixture.Http.Result = selection.GetProperty("response").GetProperty("result").Clone();
        JsonElement result = await gateway.OpenSelectionProjectionAsync(parameters, CancellationToken.None);
        Assert.IsTrue(JsonElement.DeepEquals(fixture.Http.Result, result));
        Assert.AreEqual(fixture.Session.WorkspaceId, fixture.Http.LastWire.GetProperty("workspaceId").GetGuid());
        Assert.AreEqual(fixture.Session.SessionEpoch, fixture.Http.LastWire.GetProperty("sessionEpoch").GetUInt64());
        Assert.AreEqual(1, fixture.Http.ProductCalls);
        fixture.Http.Error = true;
        RpcRemoteException error = await Assert.ThrowsExactlyAsync<RpcRemoteException>(() =>
            gateway.OpenSelectionProjectionAsync(parameters, CancellationToken.None));
        Assert.AreEqual(-32602, error.Code);
        Assert.AreEqual(2, fixture.Http.ProductCalls);
        fixture.Http.Error = false;
        fixture.Http.RpcEntered = new(TaskCreationOptions.RunContinuationsAsynchronously);
        fixture.Http.ReplyGate = new(TaskCreationOptions.RunContinuationsAsynchronously);
        Task<JsonElement> pending = gateway.OpenSelectionProjectionAsync(parameters, CancellationToken.None);
        try
        {
            await fixture.Http.RpcEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Task close = fixture.CloseAsync();
            await Assert.ThrowsAsync<OperationCanceledException>(() => pending.WaitAsync(TimeSpan.FromSeconds(5)));
            await close.WaitAsync(TimeSpan.FromSeconds(5));
        }
        finally { fixture.Http.ReplyGate.TrySetResult(); }
        Assert.AreEqual(3, fixture.Http.ProductCalls);
        Assert.AreEqual(1, fixture.Http.ProductHandshakes);
    }

    [TestMethod]
    public async Task DefaultViewOwnerUsesGoEpochAndDoesNotFallbackOnErrorOrClose()
    {
        await using var fixture = await Fixture.OpenAsync(useTestPolicy: false);
        using var gateway = fixture.Factory.CaptureHostProductRpcBinding()!
            .CreateGateway(fixture.Leases, fixture.Http);
        DirectoryInfo directory = new(AppContext.BaseDirectory);
        while (!File.Exists(Path.Combine(directory.FullName, "pyproject.toml")))
            directory = directory.Parent ?? throw new InvalidOperationException("Repository not found.");
        using JsonDocument oracle = JsonDocument.Parse(File.ReadAllText(Path.Combine(
            directory.FullName, "contracts", "v2", "query-view-python-oracle.json")));
        JsonElement view = oracle.RootElement.GetProperty("cases")[0];
        JsonElement parameters = view.GetProperty("request").GetProperty("params");
        fixture.Http.Result = view.GetProperty("response").GetProperty("result").Clone();
        JsonElement result = await gateway.QueryViewAsync(parameters, CancellationToken.None);
        Assert.IsTrue(JsonElement.DeepEquals(fixture.Http.Result, result));
        Assert.AreEqual(fixture.Session.WorkspaceId, fixture.Http.LastWire.GetProperty("workspaceId").GetGuid());
        Assert.AreEqual(fixture.Session.SessionEpoch, fixture.Http.LastWire.GetProperty("sessionEpoch").GetUInt64());
        Assert.AreEqual(1, fixture.Http.ProductCalls);
        fixture.Http.Error = true;
        RpcRemoteException error = await Assert.ThrowsExactlyAsync<RpcRemoteException>(() =>
            gateway.QueryViewAsync(parameters, CancellationToken.None));
        Assert.AreEqual(-32602, error.Code);
        Assert.AreEqual(2, fixture.Http.ProductCalls);
        fixture.Http.Error = false;
        fixture.Http.RpcEntered = new(TaskCreationOptions.RunContinuationsAsynchronously);
        fixture.Http.ReplyGate = new(TaskCreationOptions.RunContinuationsAsynchronously);
        Task<JsonElement> pending = gateway.QueryViewAsync(parameters, CancellationToken.None);
        try
        {
            await fixture.Http.RpcEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Task close = fixture.CloseAsync();
            await Assert.ThrowsAsync<OperationCanceledException>(() => pending.WaitAsync(TimeSpan.FromSeconds(5)));
            await close.WaitAsync(TimeSpan.FromSeconds(5));
        }
        finally { fixture.Http.ReplyGate.TrySetResult(); }
        Assert.AreEqual(3, fixture.Http.ProductCalls);
        Assert.AreEqual(1, fixture.Http.ProductHandshakes);
    }

    private static JsonElement Json(string value)
    {
        using JsonDocument document = JsonDocument.Parse(value);
        return document.RootElement.Clone();
    }

    private sealed class Fixture : IAsyncDisposable
    {
        private readonly string _root = Path.Combine(Path.GetTempPath(), "vibetable-binding-" + Guid.NewGuid().ToString("N"));
        private readonly SidecarPeer _peer = new();
        private readonly WorkspaceSessionManager _sessions;
        internal ProductionWorkspaceRuntimeFactory Factory { get; }
        internal WorkspaceSessionEnvelopeFilter Leases { get; }
        internal PythonBackendSupervisor Backend { get; private set; } = null!;
        internal BackendLaunchOptions BackendOptions { get; private set; } = null!;
        internal PocketBaseSupervisor Sidecar { get; private set; } = null!;
        internal HttpPeer Http { get; }
        internal Action? BeforeSidecarReady { get; set; }
        internal Action<BackendState>? BeforeBackendState { get; set; }
        internal string SheetPath => Path.Combine(_root, "交接清单.csv");
        internal WorkspaceSessionV2 Session => _sessions.Current;
        internal WorkspaceSessionManager Sessions => _sessions;

        private Fixture(bool useTestPolicy, Action? beforePythonStart = null,
            IWorkspaceProtectionHook? protection = null)
        {
            ProductRpcCapabilityManifest productPolicy = useTestPolicy
                ? ProductRpcCapabilityManifest.CreateForTests(new ProductRpcCapability(
                    "schema.list", "workspace", "hostOnly", "schema.read", "goSidecar", "read"))
                : ProductRpcCapabilityManifest.Default;
            Http = new HttpPeer(productPolicy.GetProductSidecarRegistrations());
            DirectoryInfo directory = new(AppContext.BaseDirectory);
            while (!File.Exists(Path.Combine(directory.FullName, "pyproject.toml")))
                directory = directory.Parent ?? throw new InvalidOperationException("Repository not found.");
            Factory = new ProductionWorkspaceRuntimeFactory(
                () => new PocketBaseLaunchOptions
                {
                    ExecutablePath = "test-peer",
                    DataDirectory = "unused",
                    ExpectedIdentity = new("vibetable.sidecar.ready.v1", "v1", "0.40.1", "1", "migration-hash"),
                    StopTimeout = TimeSpan.FromSeconds(1),
                    CrashRestartLimit = 0,
                },
                () => new BackendLaunchOptions
                {
                    Command = "uv",
                    Arguments = $"run --frozen --no-sync python \"{Path.Combine(directory.FullName, "tests", "contract", "fake_backend.py")}\"",
                    WorkingDirectory = directory.FullName,
                    StopTimeout = TimeSpan.FromSeconds(1),
                },
                (sidecarOptions, backendOptions) =>
                {
                    Http.Environment = sidecarOptions.Environment;
                    Sidecar = new PocketBaseSupervisor(sidecarOptions, _peer, _peer);
                    // Hold the existing notification seam before runtime recovery observes Ready.
                    Sidecar.StatusChanged += (_, status) =>
                    {
                        if (status.State == PocketBaseState.Ready) BeforeSidecarReady?.Invoke();
                    };
                    BackendOptions = backendOptions;
                    Backend = new PythonBackendSupervisor(backendOptions);
                    Backend.StateChanged += (_, state) => BeforeBackendState?.Invoke(state);
                    return new(Sidecar, Backend, new WorkspaceV2HttpGateway(Sidecar, Http));
                },
                productPolicy, beforePythonStart: beforePythonStart);
            _sessions = new WorkspaceSessionManager(new WorkspaceRegistry(_root), Factory, protection);
            Leases = new WorkspaceSessionEnvelopeFilter(_sessions);
            _sessions.SetRequestDrainHook(Leases);
        }

        internal static async Task<Fixture> OpenAsync(bool useTestPolicy = true, Action? beforePythonStart = null,
            IWorkspaceProtectionHook? protection = null, WorkspaceOpenMode mode = WorkspaceOpenMode.ReadOnly,
            IReadOnlyList<string>? workspaceMethods = null)
        {
            var fixture = new Fixture(useTestPolicy, beforePythonStart, protection);
            fixture.Http.WorkspaceMethods = workspaceMethods ?? [];
            try
            {
                WorkspaceLayoutResult layout = WorkspaceLayout.Create(Path.Combine(fixture._root, "workspace"),
                    "Binding", WorkspaceStorageMode.Direct, WorkspaceEncryptionMode.Convenient);
                new WorkspaceRegistry(fixture._root).Register(new WorkspaceRegistryEntryV2
                {
                    ContractVersion = "2.0",
                    WorkspaceId = layout.Manifest.WorkspaceId,
                    DisplayName = "Binding",
                    SelectedRoot = layout.SelectedRoot,
                    ActivityRoot = null,
                    StorageKind = WorkspaceStorageKind.Fixed,
                    CoordinationStrength = WorkspaceCoordinationStrength.Strong,
                    LastOpenedAt = null,
                    LastKnownHealth = WorkspaceHealth.Healthy,
                    LastSnapshotAt = null,
                    LastSyncAt = null,
                    PendingSync = false,
                });
                await fixture._sessions.OpenAsync(layout.Manifest.WorkspaceId, mode);
                return fixture;
            }
            catch { await fixture.DisposeAsync(); throw; }
        }

        internal Task CloseAsync() => _sessions.CloseAsync("binding-test");

        public async ValueTask DisposeAsync()
        {
            await _sessions.DisposeAsync();
            Leases.Dispose();
            await Factory.DisposeAsync();
            Http.Dispose();
            Assert.IsTrue(_peer.Processes.All(process => process.HasExited));
            Directory.Delete(_root, recursive: true);
        }
    }

    private sealed class HttpPeer(
        IReadOnlyList<ProductSidecarRegistration> registrations) : HttpMessageHandler
    {
        internal IReadOnlyList<string> WorkspaceMethods { get; set; } = [];
        internal Func<JsonElement, JsonElement>? WorkspaceResult { get; set; }
        internal Stream? RealtimeSource { get; set; }
        internal IDictionary<string, string> Environment { get; set; } = null!;
        internal int ProductCalls { get; private set; }
        internal int ProductHandshakes { get; private set; }
        internal string? LastProductMethod { get; private set; }
        internal JsonElement? LastProductParams { get; private set; }
        internal TaskCompletionSource RpcEntered { get; set; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal TaskCompletionSource? ReplyGate { get; set; }
        internal bool Error { get; set; }
        internal JsonElement? DomainError { get; set; }
        internal JsonElement Result { get; set; } = Json("""{"tables":["orders"]}""");
        internal JsonElement LastWire { get; private set; }
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            if (RealtimeSource is not null && request.RequestUri!.AbsolutePath.EndsWith("/events", StringComparison.Ordinal))
            {
                var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new StreamContent(RealtimeSource) };
                response.Content.Headers.ContentType = new("text/event-stream");
                return response;
            }
            if (request.Method == HttpMethod.Get)
            {
                if (request.RequestUri!.AbsolutePath.Contains("/product/", StringComparison.Ordinal)) ProductHandshakes++;
                return Reply(JsonSerializer.SerializeToElement(new
                {
                    contractVersion = "2.0",
                    workspaceId = Environment["VIBETABLE_WORKSPACE_ID"],
                    sessionEpoch = ulong.Parse(Environment["VIBETABLE_WORKSPACE_SESSION_EPOCH"]),
                    fenceEpoch = ulong.Parse(Environment["VIBETABLE_WORKSPACE_FENCE_EPOCH"]),
                    claimId = Environment["VIBETABLE_WORKSPACE_CLAIM_ID"],
                    rpcMethods = registrations.Select(registration => registration.Method).Concat(WorkspaceMethods).ToArray(),
                    registrations = registrations.Select(registration => new
                    {
                        method = registration.Method,
                        scope = registration.Scope,
                    }).ToArray(),
                }));
            }
            if (request.RequestUri!.AbsolutePath.EndsWith("/drain", StringComparison.Ordinal))
                return Reply(Json("""{"sourceEpoch":"test-epoch","sourceSequence":0,"chainHash":"test-chain"}"""));
            ProductCalls++;
            JsonElement call = Json(await request.Content!.ReadAsStringAsync(token));
            LastWire = call.GetProperty("wire").Clone();
            if (call.TryGetProperty("method", out JsonElement postedMethod) && postedMethod.ValueKind == JsonValueKind.String)
            {
                LastProductMethod = postedMethod.GetString();
                LastProductParams = call.TryGetProperty("params", out JsonElement postedParams)
                    ? postedParams.Clone() : default;
            }
            RpcEntered.TrySetResult();
            if (ReplyGate is not null) await ReplyGate.Task.WaitAsync(token);
            if (DomainError is JsonElement domainError)
                return Reply(JsonSerializer.SerializeToElement(new {jsonrpc = "2.0", id = call.GetProperty("id"), wire = LastWire, error = domainError}));
            if (Error)
                return Reply(JsonSerializer.SerializeToElement(new
                {
                    jsonrpc = "2.0",
                    id = call.GetProperty("id"),
                    wire = call.GetProperty("wire"),
                    error = new { code = -32602, message = "Invalid params" },
                }));
            return Reply(JsonSerializer.SerializeToElement(new
            {
                jsonrpc = "2.0",
                id = call.GetProperty("id"),
                wire = call.GetProperty("wire"),
                result = WorkspaceResult?.Invoke(call) ?? Result,
            }));
        }
        private static HttpResponseMessage Reply(JsonElement result) => new(HttpStatusCode.OK)
        { Content = new StringContent(result.GetRawText()) };
    }

    private sealed class SidecarPeer : IPocketBaseProcessFactory, IPocketBaseHealthProbe
    {
        internal List<ProcessPeer> Processes { get; } = [];
        public IPocketBaseProcess Start(PocketBaseProcessStartRequest request)
        {
            var process = new ProcessPeer();
            Processes.Add(process);
            return process;
        }
        public Task<PocketBaseHealthStatus?> GetHealthAsync(Uri endpoint, string sessionSecret, CancellationToken token)
            => Task.FromResult<PocketBaseHealthStatus?>(new("ok", "ok", true, true,
                new("v1", "0.40.1", "1", "migration-hash")));
        public Task<bool> RequestShutdownAsync(Uri endpoint, string sessionSecret, CancellationToken token)
        { Processes[^1].KillProcessTree(); return Task.FromResult(true); }
    }

    private sealed class ProcessPeer : IPocketBaseProcess
    {
        private readonly TaskCompletionSource _exited = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public int Id => 42;
        public bool HasExited => _exited.Task.IsCompleted;
        public int? ExitCode => HasExited ? 0 : null;
        public TextReader StandardOutput { get; } = new StringReader("""
            {"contract":"vibetable.sidecar.ready.v1","event":"sidecar.ready","address":"127.0.0.1:43125","pid":42,"build":{"version":"0.1.0-dev","commit":"unknown","buildTime":"unknown","contractVersion":"v1","pocketBaseVersion":"0.40.1","celVersion":"0.31.0","schemaVersion":"1","migrationHash":"migration-hash"}}
            """);
        public TextReader StandardError { get; } = new StringReader("");
        public event EventHandler? Exited;
        public void KillProcessTree() { if (_exited.TrySetResult()) Exited?.Invoke(this, EventArgs.Empty); }
        public Task WaitForExitAsync(CancellationToken token) => _exited.Task.WaitAsync(token);
        public ValueTask DisposeAsync() { StandardOutput.Dispose(); StandardError.Dispose(); return ValueTask.CompletedTask; }
    }
}
