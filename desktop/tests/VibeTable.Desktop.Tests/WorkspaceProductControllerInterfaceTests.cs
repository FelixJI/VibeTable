using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using VibeTable.Contracts;
using VibeTable.Desktop.Services;
using VibeTable.Infrastructure.Backend;
using VibeTable.Infrastructure.PocketBase;
using VibeTable.Infrastructure.Workspace;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class WorkspaceProductControllerInterfaceTests
{
    [TestMethod]
    public async Task DispatchReportsSuccessAndStableFailureThroughReplyInterface()
    {
        using var fixture = new Fixture();

        await fixture.Controller.DispatchAsync(Request("workspace.list", "list-1"));
        await fixture.Controller.DispatchAsync(Request("workspace.open", "open-1"));

        Assert.AreEqual(2, fixture.Reply.Responses.Count);
        Assert.IsTrue(fixture.Reply.Responses[0].GetProperty("ok").GetBoolean());
        Assert.IsFalse(fixture.Reply.Responses[1].GetProperty("ok").GetBoolean());
        Assert.AreEqual(
            "workspace.request_invalid",
            fixture.Reply.Responses[1]
                .GetProperty("error")
                .GetProperty("code")
                .GetString());
    }

    [TestMethod]
    public async Task SnapshotImportReportsCancelledSelectionAndRetiredPlanWithoutOpeningAWorkspace()
    {
        using var fixture = new Fixture();
        await fixture.Controller.DispatchAsync(Request("snapshot.inspectPackage", "cancelled",
            new { pathGrant = WorkspacePathGrantStore.SnapshotImportSentinel, credential = (string?)null }));
        await fixture.Controller.DispatchAsync(Request("snapshot.import", "retired",
            new { planId = Guid.NewGuid(), credential = (string?)null, targetMode = "newWorkspace", targetWorkspaceId = (string?)null }));
        await fixture.Controller.DispatchAsync(Request("snapshot.openAsNewWorkspace", "closed",
            new { snapshotId = Guid.NewGuid() }));
        CollectionAssert.AreEqual(new[] { "cancelled", "retired", "closed" }, fixture.Reply.RequestIds);
        CollectionAssert.AreEqual(new[] { "workspace.path_selection_cancelled", "snapshot.import_plan_stale", "workspace.session_required" },
            fixture.Reply.Responses.Select(response => response.GetProperty("error").GetProperty("code").GetString()).ToArray());
        Assert.IsNull(fixture.Session.CurrentSession.WorkspaceId);
        Assert.AreEqual(0, fixture.Bootstrap.PostCount);
    }

    [TestMethod]
    public async Task DispatchPreservesTheStableWorkspaceActivationTimeoutCode()
    {
        using var fixture = new Fixture();
        Guid workspaceId = Guid.NewGuid();
        fixture.RegistryTopology.Open = (_, _, _, _) =>
            Task.FromException<WorkspaceSessionV2>(
                new WorkspaceActivationTimeoutException(
                    WorkspaceActivationStage.Sidecar,
                    TimeSpan.FromSeconds(60)));

        await fixture.Controller.DispatchAsync(Request(
            "workspace.open",
            "open-timeout",
            new
            {
                workspaceId = workspaceId.ToString("D"),
                openMode = "writable",
            }));

        JsonElement response = fixture.Reply.Responses.Single();
        Assert.IsFalse(response.GetProperty("ok").GetBoolean());
        Assert.AreEqual(
            WorkspaceActivationTimeoutException.ErrorCode,
            response.GetProperty("error").GetProperty("code").GetString());
    }

    [TestMethod]
    public async Task DispatchPreservesActivationTimeoutThroughSwitchRollback()
    {
        using var fixture = new Fixture();
        Guid workspaceId = Guid.NewGuid();
        var timeout = new WorkspaceActivationTimeoutException(
            WorkspaceActivationStage.Backend,
            TimeSpan.FromSeconds(90));
        fixture.RegistryTopology.Open = (_, _, _, _) =>
            Task.FromException<WorkspaceSessionV2>(
                new WorkspaceSwitchException(
                    "target activation failed",
                    timeout,
                    OpenSession(Guid.NewGuid(), 21)));

        await fixture.Controller.DispatchAsync(Request(
            "workspace.switch",
            "switch-timeout",
            new
            {
                targetWorkspaceId = workspaceId.ToString("D"),
                openMode = "writable",
            }));

        JsonElement response = fixture.Reply.Responses.Single();
        Assert.IsFalse(response.GetProperty("ok").GetBoolean());
        Assert.AreEqual(
            WorkspaceActivationTimeoutException.ErrorCode,
            response.GetProperty("error").GetProperty("code").GetString());
    }

    [TestMethod]
    public async Task OpenUsesOneSessionPortForSuccessFailureAndCancellation()
    {
        using var fixture = new Fixture();
        Guid workspaceId = Guid.NewGuid();
        WorkspaceSessionV2 opened = OpenSession(workspaceId, 19);
        fixture.RegistryTopology.Open = (_, _, _, _) => Task.FromResult(opened);

        WorkspaceSessionV2 result = await fixture.Controller.OpenAsync(
            workspaceId,
            WorkspaceOpenMode.Writable,
            switching: true,
            CancellationToken.None);

        Assert.AreSame(opened, result);
        Assert.AreEqual((workspaceId, true), fixture.RegistryTopology.LastOpen);

        fixture.RegistryTopology.Open = (_, _, _, _) =>
            Task.FromException<WorkspaceSessionV2>(new InvalidOperationException("failed"));
        await Assert.ThrowsExactlyAsync<InvalidOperationException>(() =>
            fixture.Controller.OpenAsync(
                workspaceId,
                WorkspaceOpenMode.Writable,
                switching: false,
                CancellationToken.None));

        fixture.RegistryTopology.Open = (_, _, _, token) =>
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

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task ReplicaQueryAcceptsOnlyTheEpochThatRequestedDurableStatus(bool changeEpoch)
    {
        using var topology = new WorkspaceRegistryTopologyTestContext("vibetable-replica-status-");
        using var fixture = new Fixture();
        var registered = topology.AddDirectWorkspace("Replica");
        var session = OpenSession(registered.WorkspaceId, 8);
        fixture.Session.CurrentSession = session;
        fixture.Session.CurrentWorkspace = registered with { ActivityRoot = Path.Combine(topology.Root, "active") };
        fixture.Session.Capabilities = Capabilities(session, "replica.status");
        using var handler = new RecordingHandler(request =>
        {
            using var rpc = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            var call = rpc.RootElement;
            var wire = call.GetProperty("wire");
            Assert.AreEqual("replica.status", call.GetProperty("method").GetString());
            Assert.AreEqual(session.SessionEpoch, wire.GetProperty("sessionEpoch").GetUInt64());
            if (changeEpoch)
                fixture.Session.CurrentSession = session with { SessionEpoch = session.SessionEpoch + 1 };
            return JsonResponse(call.GetProperty("id").GetString()!, wire,
                """{"coordinationStrength":"advisory","pendingSync":false,"syncState":"replicated"}""");
        });
        using var gateway = Gateway(handler);
        fixture.Session.Gateway = gateway;
        var query = new WorkspaceReplicaStatusQuery(fixture.Session);
        var read = query.ReadAsync(registered.WorkspaceId, session.SessionEpoch, CancellationToken.None);
        if (changeEpoch)
        {
            await Assert.ThrowsExactlyAsync<InvalidOperationException>(() => read);
        }
        else
        {
            var envelope = await read;
            Assert.AreEqual("replicated", envelope.Status.SyncState);
            Assert.IsFalse(envelope.Status.PendingSync);
            Assert.AreEqual(registered.WorkspaceId, envelope.Wire.GetProperty("workspaceId").GetGuid());
        }
    }

    [TestMethod]
    public async Task StorageRequestPublishesBootstrapOnlyAfterConfirmedRelocation()
    {
        using var topology = new WorkspaceRegistryTopologyTestContext("vibetable-storage-dispatch-");
        var workspace = topology.AddDirectWorkspace("Selected");
        string target = Path.Combine(topology.Root, "relocated");
        topology.Picker.SelectedRoot = target;
        using var fixture = new Fixture(topology.Picker, topology);
        await fixture.Controller.DispatchAsync(Request("workspace.storage.preview", "preview", new
        {
            workspaceId = workspace.WorkspaceId, action = "relocate", targetMode = "direct",
            selectedRootGrant = "host-picker://workspace-root",
        }));
        var preview = fixture.Reply.Responses.Single();
        Assert.IsTrue(preview.GetProperty("ok").GetBoolean(), preview.GetRawText());
        Guid planId = preview.GetProperty("result").GetProperty("planId").GetGuid();
        await fixture.Controller.DispatchAsync(Request("workspace.storage.apply", "typo",
            new { planId, confirmation = "Other" }));
        var rejected = fixture.Reply.Responses.Last();
        Assert.AreEqual("workspace.storage_confirmation_mismatch",
            rejected.GetProperty("error").GetProperty("code").GetString());
        Assert.AreEqual(workspace.SelectedRoot, topology.Registry.List().Single().SelectedRoot);
        Assert.AreEqual(0, fixture.Bootstrap.PostCount);

        await fixture.Controller.DispatchAsync(Request("workspace.storage.apply", "confirmed",
            new { planId, confirmation = workspace.DisplayName }));

        Assert.AreEqual("applied",
            fixture.Reply.Responses.Last().GetProperty("result").GetProperty("status").GetString());
        Assert.AreEqual(target, topology.Registry.List().Single().SelectedRoot);
        Assert.AreEqual(workspace.WorkspaceId, WorkspaceLayout.ReadManifest(target).WorkspaceId);
        Assert.AreEqual(1, topology.Picker.WorkspacePickCount);
        Assert.AreEqual(1, fixture.Bootstrap.PostCount);
    }

    [TestMethod]
    [DataRow("snapshot.applyRestore", "prepared", false)]
    [DataRow("repository.applyKeyRotation", "hostRestartRequired", false)]
    [DataRow("snapshot.applyRestore", "prepared", true)]
    [DataRow("repository.applyKeyRotation", "hostRestartRequired", true)]
    public async Task MaintenanceAcknowledgesOldEpochBeforeRestarting(string method, string state, bool restartFails)
    {
        using var fixture = new Fixture();
        var session = OpenSession(Guid.NewGuid(), 12);
        var scope = ScopeFor(session, 1);
        JsonElement wire = RequestWire(scope);
        using var handler = new RecordingHandler(_ =>
            JsonResponse("maintenance", wire, JsonSerializer.Serialize(new { state })));
        using var gateway = Gateway(handler);
        fixture.Session.CurrentSession = session;
        fixture.Session.Gateway = gateway;
        fixture.Session.Capabilities = Capabilities(session, method);
        bool released = false;
        fixture.Session.Lease = new WorkspaceRequestEpochLease(scope, CancellationToken.None, () => released = true);
        string? restart = null;
        fixture.Session.OnRestart = (action, id, epoch) =>
        {
            Assert.IsTrue(released, "A held lease would block the restart drain.");
            Assert.AreEqual("maintenance", fixture.Reply.RequestIds.Single());
            Assert.IsTrue(fixture.Reply.Responses.Single().GetProperty("ok").GetBoolean());
            Assert.AreEqual(scope.WorkspaceId, id);
            Assert.AreEqual(scope.SessionEpoch, epoch);
            restart = action;
            if (restartFails) throw new IOException("test path must stay private");
        };
        fixture.Host.RecordErrors = restartFails;

        await fixture.Controller.DispatchAsync(Request(method, "maintenance", scope: scope));

        Assert.AreEqual(method, restart);
        Assert.AreEqual(1, fixture.Bootstrap.PostCount);
        if (restartFails)
        {
            StringAssert.Contains(fixture.Host.LastError!, nameof(IOException));
            Assert.IsFalse(fixture.Host.LastError!.Contains("test path"));
        }
    }

    [TestMethod]
    public void SessionChangedAndPostBootstrapPublishCurrentEpochThroughPublicInterface()
    {
        using var fixture = new Fixture();
        Guid workspaceId = Guid.NewGuid();
        fixture.Session.CurrentSession = OpenSession(workspaceId, 42);

        fixture.Controller.OnSessionChanged(
            new WorkspaceSessionChangedEventArgs(fixture.Session.CurrentSession, 7));

        Assert.AreEqual(1, fixture.Host.Scheduled);
        Assert.AreEqual(1, fixture.Host.OpenProductWorkspaceCalls);
        Assert.AreSame(
            fixture.Session.CurrentSession,
            fixture.ReplicaStatus.LastBound);
        Assert.AreEqual(1, fixture.Bootstrap.PostCount);

        fixture.Controller.PostBootstrap();
        Assert.AreEqual(2, fixture.Bootstrap.PostCount);
    }

    [TestMethod]
    [DataRow(false, false)]
    [DataRow(true, false)]
    [DataRow(false, true)]
    public async Task RetiredForwardSettlesCallerOnce(bool completedAfterRetirement, bool refreshAfterSuccess)
    {
        using var fixture = new Fixture();
        using var retired = new CancellationTokenSource();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var scope = new WorkspaceWireScope
        {
            Scope = "workspace",
            WorkspaceId = Guid.NewGuid(),
            SessionEpoch = 7,
            OperationId = Guid.NewGuid(),
            Sequence = 1,
        };
        JsonElement wire = JsonSerializer.SerializeToElement(scope,
            new JsonSerializerOptions(JsonSerializerDefaults.Web));
        string method = refreshAfterSuccess ? "replica.forceTakeover" : "snapshot.list";
        fixture.ReplicaStatus.Refresh = (_, _, token) =>
        {
            fixture.Session.LeaseCurrent = false;
            retired.Cancel();
            return Task.FromCanceled(token);
        };
        int completedLeases = 0;
        fixture.Session.Lease = new WorkspaceRequestEpochLease(
            scope, retired.Token, () => completedLeases++);
        fixture.Session.CurrentSession = OpenSession(scope.WorkspaceId, scope.SessionEpoch);
        fixture.Session.Capabilities = new WorkspaceV2SidecarCapabilities(
            "2.0", scope.WorkspaceId.ToString("D"), 7, 1, Guid.NewGuid().ToString("D"),
            [method]);
        using var handler = new ForwardHandler(async (_, token) =>
        {
            entered.TrySetResult();
            if (completedAfterRetirement) await finish.Task;
            else if (!refreshAfterSuccess) await Task.Delay(Timeout.InfiniteTimeSpan, token);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(JsonSerializer.Serialize(new
                {
                    jsonrpc = "2.0",
                    id = "retired-forward",
                    wire,
                    result = new { snapshots = Array.Empty<object>() },
                }), Encoding.UTF8, "application/json"),
            };
        });
        using var gateway = new WorkspaceV2HttpGateway(() => new PocketBaseAdminContext(
            new Uri("http://127.0.0.1:8090/"), new Uri("http://127.0.0.1:8090/"),
            "X-VibeTable-Session", "test-secret"), handler);
        fixture.Session.Gateway = gateway;
        RoutedWebRequest request = Request(method, "retired-forward") with
        {
            Scope = scope,
            Wire = wire,
        };
        Task dispatch = fixture.Controller.DispatchAsync(request);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(2));
        if (!refreshAfterSuccess)
        {
            fixture.Session.LeaseCurrent = false;
            if (!completedAfterRetirement) retired.Cancel();
            finish.TrySetResult();
        }
        await dispatch;

        Assert.AreEqual(1, completedLeases);
        JsonElement response = fixture.Reply.Responses.Single();
        Assert.AreEqual(refreshAfterSuccess, response.GetProperty("ok").GetBoolean());
        if (!refreshAfterSuccess)
        {
            Assert.AreEqual("workspace.session_stale", response.GetProperty("error").GetProperty("code").GetString());
            Assert.AreEqual(JsonValueKind.Null, response.GetProperty("result").ValueKind);
        }
        Assert.IsTrue(JsonElement.DeepEquals(wire, response.GetProperty("wire")));
        Assert.AreEqual("retired-forward", fixture.Reply.RequestIds.Single());
        Assert.AreEqual(0, fixture.Reply.Notifications.Count);
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task PickerReentryCannotSendLaterWorkspaceSequenceBeforeExport(bool cancelPicker)
    {
        var picker = new NullPathPicker();
        using var fixture = new Fixture(picker);
        var scope = new WorkspaceWireScope
        {
            Scope = "workspace", WorkspaceId = Guid.NewGuid(), SessionEpoch = 7,
            OperationId = Guid.NewGuid(), Sequence = 100,
        };
        var options = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        JsonElement wire = JsonSerializer.SerializeToElement(scope, options);
        JsonElement laterWire = JsonSerializer.SerializeToElement(
            scope with { OperationId = Guid.NewGuid(), Sequence = 101 }, options);
        fixture.Session.Lease = new WorkspaceRequestEpochLease(scope, CancellationToken.None, () => { });
        fixture.Session.CurrentSession = OpenSession(scope.WorkspaceId, scope.SessionEpoch);
        fixture.Session.Capabilities = new WorkspaceV2SidecarCapabilities(
            "2.0", scope.WorkspaceId.ToString("D"), 7, 1, Guid.NewGuid().ToString("D"), ["snapshot.export"]);
        ulong watermark = 0;
        var received = new List<ulong>();
        using var handler = new ForwardHandler(async (request, token) =>
        {
            using JsonDocument body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(token));
            JsonElement root = body.RootElement;
            JsonElement requestWire = root.GetProperty("wire");
            ulong sequence = requestWire.GetProperty("sequence").GetUInt64();
            received.Add(sequence);
            object payload = sequence <= watermark
                ? new { jsonrpc = "2.0", id = root.GetProperty("id").GetString(), wire = requestWire,
                    error = new { code = "workspace.sequence_stale", message = "stale", retryable = false } }
                : new { jsonrpc = "2.0", id = root.GetProperty("id").GetString(), wire = requestWire, result = new { } };
            watermark = Math.Max(watermark, sequence);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(JsonSerializer.Serialize(payload), Encoding.UTF8, "application/json"),
            };
        });
        using var gateway = new WorkspaceV2HttpGateway(() => new PocketBaseAdminContext(
            new Uri("http://127.0.0.1:8090/"), new Uri("http://127.0.0.1:8090/"),
            "X-VibeTable-Session", "test-secret"), handler);
        fixture.Session.Gateway = gateway;
        Task<WorkspaceV2ForwardResult>? later = null;
        picker.SnapshotExport = () =>
        {
            later = gateway.ForwardAsync("host-query", "fileHistory.queryDocuments", laterWire,
                JsonSerializer.SerializeToElement(new { }), null, CancellationToken.None);
            return cancelPicker ? null : Path.Combine(Path.GetTempPath(), "ordered-export.vtsnapshot");
        };
        await fixture.Controller.DispatchAsync(Request("snapshot.export", "export",
            new { pathGrant = WorkspacePathGrantStore.SnapshotExportSentinel }) with { Scope = scope, Wire = wire });
        Assert.IsNotNull(later);
        Assert.IsNull((await later.WaitAsync(TimeSpan.FromSeconds(5))).Error);
        JsonElement response = fixture.Reply.Responses.Single();
        Assert.AreEqual(!cancelPicker, response.GetProperty("ok").GetBoolean(), response.GetRawText());
        if (cancelPicker)
            Assert.AreEqual("workspace.path_selection_cancelled",
                response.GetProperty("error").GetProperty("code").GetString());
        CollectionAssert.AreEqual(cancelPicker ? new ulong[] { 101 } : [100, 101], received);
    }
    [TestMethod]
    public async Task StartedRpcCancellationWaitsForTheActualExchangeToExit()
    {
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var handler = new ForwardHandler(async (request, _) =>
        {
            using JsonDocument body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync());
            entered.TrySetResult();
            // Deliberately delay transport teardown after cancellation is requested.
            await release.Task;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(JsonSerializer.Serialize(new
                {
                    jsonrpc = "2.0", id = "active", wire = body.RootElement.GetProperty("wire"), result = new { },
                }), Encoding.UTF8, "application/json"),
            };
        });
        using var gateway = new WorkspaceV2HttpGateway(() => new PocketBaseAdminContext(
            new Uri("http://127.0.0.1:8090/"), new Uri("http://127.0.0.1:8090/"),
            "X-VibeTable-Session", "test-secret"), handler);
        using var cancellation = new CancellationTokenSource();
        JsonElement wire = JsonSerializer.SerializeToElement(new { scope = "workspace", sequence = 1 });
        Task<WorkspaceV2ForwardResult> pending = gateway.ForwardAsync("active", "snapshot.list",
            wire, JsonSerializer.SerializeToElement(new { }), null, cancellation.Token);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        cancellation.Cancel();
        try
        {
            Assert.IsFalse(pending.IsCompleted,
                "A started exchange must retain its caller's lease until transport teardown completes.");
        }
        finally
        {
            release.TrySetResult();
        }
        await Assert.ThrowsAsync<OperationCanceledException>(async () => await pending);
    }
    private sealed class ForwardHandler(
        Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> send) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request, CancellationToken cancellationToken) => send(request, cancellationToken);
    }

    [TestMethod]
    public async Task DispatchForwardsProvisionalReplicaForceTakeoverWithCurrentScope()
    {
        using var fixture = new Fixture();
        fixture.Session.CaptureCurrentSession = true;
        WorkspaceSessionV2 provisional = ProvisionalSession(Guid.NewGuid(), 42);
        WorkspaceWireScope scope = ScopeFor(provisional, sequence: 7);
        fixture.Session.CurrentSession = provisional;
        fixture.Session.Capabilities = Capabilities(
            provisional,
            "replica.forceTakeover");
        var handler = new RecordingHandler(request =>
        {
            Assert.AreEqual("/api/vibetable/v2/rpc", request.RequestUri!.AbsolutePath);
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            Assert.AreEqual("replica.forceTakeover", body.RootElement.GetProperty("method").GetString());
            Assert.AreEqual("force-1", body.RootElement.GetProperty("id").GetString());
            Assert.IsTrue(JsonElement.DeepEquals(
                RequestWire(scope),
                body.RootElement.GetProperty("wire")));
            Assert.AreEqual("provisional", body.RootElement
                .GetProperty("params").GetProperty("mode").GetString());
            return JsonResponse(
                "force-1",
                body.RootElement.GetProperty("wire"),
                "{\"fenceEpoch\":3,\"claimId\":\"22222222-2222-4222-8222-222222222222\",\"mode\":\"provisional\"}");
        });
        fixture.Session.Gateway = Gateway(handler);

        await fixture.Controller.DispatchAsync(Request(
            "replica.forceTakeover",
            "force-1",
            new { mode = "provisional" },
            scope));

        JsonElement response = fixture.Reply.Responses.Single();
        Assert.IsTrue(response.GetProperty("ok").GetBoolean());
        JsonElement result = response.GetProperty("result");
        Assert.AreEqual(3, result.GetProperty("fenceEpoch").GetInt32());
        Assert.AreEqual("22222222-2222-4222-8222-222222222222", result
            .GetProperty("claimId").GetString());
        Assert.AreEqual("provisional", result.GetProperty("mode").GetString());
    }

    [TestMethod]
    public async Task DispatchRelaysProvisionalConflictApplySidecarRejection()
    {
        using var fixture = new Fixture();
        fixture.Session.CaptureCurrentSession = true;
        WorkspaceSessionV2 provisional = ProvisionalSession(Guid.NewGuid(), 43);
        WorkspaceWireScope scope = ScopeFor(provisional, sequence: 8);
        fixture.Session.CurrentSession = provisional;
        fixture.Session.Capabilities = Capabilities(provisional, "conflict.apply");
        Guid planId = Guid.NewGuid();
        fixture.Session.Gateway = Gateway(new RecordingHandler(request =>
        {
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            Assert.AreEqual("conflict.apply", body.RootElement.GetProperty("method").GetString());
            JsonElement parameters = body.RootElement.GetProperty("params");
            Assert.AreEqual(1, parameters.EnumerateObject().Count());
            Assert.AreEqual(planId.ToString("D"), parameters.GetProperty("planId").GetString());
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "{\"jsonrpc\":\"2.0\",\"id\":\"conflict-1\",\"wire\":"
                    + body.RootElement.GetProperty("wire").GetRawText()
                    + ",\"error\":{\"code\":\"conflict.plan_stale\",\"message\":\"retry\",\"retryable\":false}}",
                    Encoding.UTF8,
                    "application/json"),
            };
        }));

        await fixture.Controller.DispatchAsync(Request(
            "conflict.apply", "conflict-1", new { planId = planId.ToString("D") }, scope));

        JsonElement response = fixture.Reply.Responses.Single();
        Assert.IsFalse(response.GetProperty("ok").GetBoolean());
        Assert.AreEqual("conflict.plan_stale", response.GetProperty("error")
            .GetProperty("code").GetString());
    }

    private static string FileChangeResult(string method) => method switch
    {
        "fileHistory.applyPendingChange" => """{"changeId":"c-1","state":"applied","document":null}""",
        "fileHistory.organize" or "fileHistory.rename" or "fileHistory.createFolders" => """{"count":1}""",
        _ => """{"revisionId":"33333333-3333-4333-8333-333333333333"}""",
    };

    [TestMethod]
    [DataRow("fileHistory.restore", "restore")]
    [DataRow("fileHistory.upgrade", "upgrade")]
    [DataRow("fileHistory.activateLeaf", "activate")]
    [DataRow("fileHistory.unlink", "unlink")]
    [DataRow("fileHistory.organize", "organize")]
    [DataRow("fileHistory.createFolders", "organize")]
    [DataRow("fileHistory.rename", "organize")]
    [DataRow("fileHistory.applyPendingChange", "pendingChange")]
    public async Task SuccessfulFileChangeForwardsNotifyTheDocumentList(
        string method,
        string expectedReason)
    {
        using var fixture = new Fixture();
        fixture.Session.CaptureCurrentSession = true;
        WorkspaceSessionV2 session = OpenSession(Guid.NewGuid(), 51);
        WorkspaceWireScope scope = ScopeFor(session, sequence: 21);
        fixture.Session.CurrentSession = session;
        fixture.Session.Capabilities = Capabilities(session, method);
        fixture.Session.Gateway = Gateway(new RecordingHandler(request =>
        {
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            string result = FileChangeResult(method);
            return JsonResponse(
                $"{expectedReason}-1",
                body.RootElement.GetProperty("wire"),
                result);
        }));

        await fixture.Controller.DispatchAsync(Request(method, $"{expectedReason}-1", new { }, scope));

        JsonElement response = fixture.Reply.Responses.Single();
        Assert.IsTrue(response.GetProperty("ok").GetBoolean(), response.GetRawText());
        (string type, JsonElement payload) = fixture.Reply.Notifications.Single();
        Assert.AreEqual("document.workspaceChanged", type);
        Assert.AreEqual(expectedReason, payload.GetProperty("reason").GetString());
        Assert.AreEqual(1, payload.GetProperty("affectedCount").GetInt32());
    }

    [TestMethod]
    public async Task ReadForwardsAndFailedFileChangesNeverNotifyTheDocumentList()
    {
        using var fixture = new Fixture();
        fixture.Session.CaptureCurrentSession = true;
        WorkspaceSessionV2 session = OpenSession(Guid.NewGuid(), 52);
        WorkspaceWireScope scope = ScopeFor(session, sequence: 22);
        fixture.Session.CurrentSession = session;
        fixture.Session.Capabilities = Capabilities(
            session, "fileHistory.readTree", "fileHistory.restore");
        fixture.Session.Gateway = Gateway(new RecordingHandler(request =>
        {
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            return body.RootElement.GetProperty("method").GetString() == "fileHistory.restore"
                ? new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(JsonSerializer.Serialize(new
                    {
                        jsonrpc = "2.0",
                        id = body.RootElement.GetProperty("id").GetString(),
                        wire = body.RootElement.GetProperty("wire"),
                        error = new
                        {
                            code = "filehistory.revision_conflict",
                            message = "stale",
                            retryable = false,
                        },
                    }), Encoding.UTF8, "application/json"),
                }
                : JsonResponse(
                    "read-1",
                    body.RootElement.GetProperty("wire"),
                    "{\"revisions\":[]}");
        }));

        await fixture.Controller.DispatchAsync(Request(
            "fileHistory.readTree",
            "read-1",
            new { documentId = "22222222-2222-4222-8222-222222222222" },
            scope));
        await fixture.Controller.DispatchAsync(Request(
            "fileHistory.restore", "conflict-1", new { }, scope));

        Assert.AreEqual(2, fixture.Reply.Responses.Count);
        Assert.IsTrue(fixture.Reply.Responses[0].GetProperty("ok").GetBoolean());
        Assert.IsFalse(fixture.Reply.Responses[1].GetProperty("ok").GetBoolean());
        Assert.AreEqual(
            "filehistory.revision_conflict",
            fixture.Reply.Responses[1].GetProperty("error").GetProperty("code").GetString());
        Assert.AreEqual(0, fixture.Reply.Notifications.Count);
    }

    [TestMethod]
    public async Task PendingChangeApplicationNotifiesOnlyAppliedResults()
    {
        using var fixture = new Fixture();
        fixture.Session.CaptureCurrentSession = true;
        WorkspaceSessionV2 session = OpenSession(Guid.NewGuid(), 54);
        WorkspaceWireScope scope = ScopeFor(session, sequence: 24);
        fixture.Session.CurrentSession = session;
        fixture.Session.Capabilities = Capabilities(
            session, "fileHistory.applyPendingChange");
        fixture.Session.Gateway = Gateway(new RecordingHandler(request =>
        {
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            string requestId = body.RootElement.GetProperty("id").GetString()!;
            JsonElement wire = body.RootElement.GetProperty("wire");
            // A dismissed observation never touches documents; only the
            // applied settlement of a real external change refreshes lists.
            return requestId switch
            {
                "dismissed-1" => JsonResponse(requestId, wire,
                    "{\"changeId\":\"c-1\",\"state\":\"dismissed\",\"document\":null}"),
                "failed-1" => new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(JsonSerializer.Serialize(new
                    {
                        jsonrpc = "2.0",
                        id = requestId,
                        wire,
                        error = new
                        {
                            code = "file_history.pending_change_apply_failed",
                            message = "apply failed",
                            retryable = false,
                        },
                    }), Encoding.UTF8, "application/json"),
                },
                _ => JsonResponse(requestId, wire,
                    "{\"changeId\":\"c-1\",\"state\":\"applied\",\"document\":null}"),
            };
        }));

        await fixture.Controller.DispatchAsync(Request(
            "fileHistory.applyPendingChange", "applied-1", new { }, scope));
        await fixture.Controller.DispatchAsync(Request(
            "fileHistory.applyPendingChange", "dismissed-1", new { }, scope));
        await fixture.Controller.DispatchAsync(Request(
            "fileHistory.applyPendingChange", "failed-1", new { }, scope));

        Assert.AreEqual(3, fixture.Reply.Responses.Count);
        Assert.IsTrue(fixture.Reply.Responses[0].GetProperty("ok").GetBoolean());
        Assert.IsTrue(fixture.Reply.Responses[1].GetProperty("ok").GetBoolean());
        Assert.IsFalse(fixture.Reply.Responses[2].GetProperty("ok").GetBoolean());
        Assert.AreEqual(
            "file_history.pending_change_apply_failed",
            fixture.Reply.Responses[2].GetProperty("error").GetProperty("code").GetString());
        (string type, JsonElement payload) = fixture.Reply.Notifications.Single();
        Assert.AreEqual("document.workspaceChanged", type);
        Assert.AreEqual("pendingChange", payload.GetProperty("reason").GetString());
        Assert.AreEqual(1, payload.GetProperty("affectedCount").GetInt32());
    }

    [TestMethod]
    [DataRow("fileHistory.restore")]
    [DataRow("fileHistory.applyPendingChange")]
    [DataRow("fileHistory.rename")]
    public async Task RetiredFileChangeForwardNeverNotifiesTheDocumentList(string method)
    {
        Assert.IsTrue(WorkspaceProductController.IsWorkspaceMutation(method));
        using var fixture = new Fixture();
        fixture.Session.CaptureCurrentSession = true;
        WorkspaceSessionV2 session = OpenSession(Guid.NewGuid(), 53);
        WorkspaceWireScope scope = ScopeFor(session, sequence: 23);
        fixture.Session.CurrentSession = session;
        fixture.Session.Capabilities = Capabilities(session, method);
        fixture.Session.Gateway = Gateway(new RecordingHandler(request =>
        {
            fixture.Session.LeaseCurrent = false;
            using JsonDocument body = JsonDocument.Parse(
                request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            string result = FileChangeResult(method);
            return JsonResponse(
                "retired-forward",
                body.RootElement.GetProperty("wire"),
                result);
        }));

        await fixture.Controller.DispatchAsync(Request(method, "retired-forward", new { }, scope));

        JsonElement response = fixture.Reply.Responses.Single();
        Assert.IsFalse(response.GetProperty("ok").GetBoolean());
        Assert.AreEqual(
            "workspace.session_stale",
            response.GetProperty("error").GetProperty("code").GetString());
        Assert.AreEqual(0, fixture.Reply.Notifications.Count);
    }

    [TestMethod]
    [DataRow("replica.forceTakeover", "readOnly", "workspace.read_only")]
    [DataRow("replica.forceTakeover", "transition", "workspace.session_stale")]
    [DataRow("replica.forceTakeover", "stale", "workspace.session_stale")]
    [DataRow("retention.apply", "provisional", "workspace.read_only")]
    public async Task DispatchRetainsNarrowProvisionalAdmissionBoundaries(
        string method,
        string sessionKind,
        string expectedCode)
    {
        using var fixture = new Fixture();
        fixture.Session.CaptureCurrentSession = true;
        WorkspaceSessionV2 provisional = ProvisionalSession(Guid.NewGuid(), 44);
        fixture.Session.CurrentSession = sessionKind switch
        {
            "readOnly" => provisional with
            {
                State = WorkspaceSessionState.OpenedReadOnly,
                OpenMode = WorkspaceOpenMode.ReadOnly,
                Provisional = false,
            },
            "transition" => provisional with { Phase = WorkspaceSessionPhase.Verifying },
            _ => provisional,
        };
        WorkspaceWireScope scope = ScopeFor(fixture.Session.CurrentSession, 9);
        if (sessionKind == "stale")
            scope = scope with { SessionEpoch = scope.SessionEpoch + 1 };
        fixture.Session.Gateway = Gateway(new RecordingHandler(_ =>
            throw new AssertFailedException("request must not reach sidecar")));

        await fixture.Controller.DispatchAsync(Request(method, "reject-1", new { }, scope));

        JsonElement response = fixture.Reply.Responses.Single();
        Assert.IsFalse(response.GetProperty("ok").GetBoolean());
        Assert.AreEqual(expectedCode, response.GetProperty("error")
            .GetProperty("code").GetString());
    }

    private static RoutedWebRequest Request(
        string method,
        string requestId,
        object? parameters = null,
        WorkspaceWireScope? scope = null)
    {
        JsonElement payload = JsonSerializer.SerializeToElement(new
        {
            @params = parameters ?? new { },
        });
        JsonElement wire = scope is null
            ? JsonSerializer.SerializeToElement(new
            {
                operationId = Guid.NewGuid().ToString("D"),
            })
            : RequestWire(scope);
        return new RoutedWebRequest(
            "workspace.v2.request",
            requestId,
            payload,
            string.Empty,
            scope,
            Wire: wire,
            V2Method: method);
    }

    private static JsonElement RequestWire(WorkspaceWireScope scope) =>
        JsonSerializer.SerializeToElement(new
        {
            scope = scope.Scope,
            workspaceId = scope.WorkspaceId.ToString("D"),
            sessionEpoch = scope.SessionEpoch,
            operationId = scope.OperationId.ToString("D"),
            sequence = scope.Sequence,
        });

    private static WorkspaceWireScope ScopeFor(
        WorkspaceSessionV2 session,
        ulong sequence) => new()
        {
            Scope = "workspace",
            WorkspaceId = session.WorkspaceId!.Value,
            SessionEpoch = session.SessionEpoch,
            OperationId = Guid.NewGuid(),
            Sequence = sequence,
        };

    private static WorkspaceSessionV2 ProvisionalSession(
        Guid workspaceId,
        ulong epoch) => new()
        {
            ContractVersion = WorkspaceV2Json.ContractVersion,
            WorkspaceId = workspaceId,
            SessionEpoch = epoch,
            State = WorkspaceSessionState.OpenedProvisional,
            OpenMode = WorkspaceOpenMode.Provisional,
            Writable = false,
            Provisional = true,
            Phase = WorkspaceSessionPhase.Idle,
            ErrorCode = null,
        };

    private static WorkspaceV2SidecarCapabilities Capabilities(
        WorkspaceSessionV2 session,
        params string[] methods) => new(
        WorkspaceV2Json.ContractVersion,
        session.WorkspaceId!.Value.ToString("D"),
        session.SessionEpoch,
        1,
        Guid.NewGuid().ToString("D"),
        methods);

    private static WorkspaceV2HttpGateway Gateway(HttpMessageHandler handler) => new(
        () => new PocketBaseAdminContext(
            new Uri("http://127.0.0.1:43125/api/vibetable/v1/admin/bootstrap"),
            new Uri("http://127.0.0.1:43125/"),
            "X-VibeTable-Session",
            "private-secret"),
        handler);

    private static HttpResponseMessage JsonResponse(
        string requestId,
        JsonElement wire,
        string result) => new(HttpStatusCode.OK)
        {
            Content = new StringContent(
                $"{{\"jsonrpc\":\"2.0\",\"id\":\"{requestId}\",\"wire\":"
                + wire.GetRawText()
                + $",\"result\":{result}}}",
                Encoding.UTF8,
                "application/json"),
        };

    private static WorkspaceSessionV2 ClosedSession() => new()
    {
        ContractVersion = WorkspaceV2Json.ContractVersion,
        WorkspaceId = null,
        SessionEpoch = 0,
        State = WorkspaceSessionState.Closed,
        OpenMode = WorkspaceOpenMode.ReadOnly,
        Writable = false,
        Provisional = false,
        Phase = WorkspaceSessionPhase.Idle,
        ErrorCode = null,
    };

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

    private sealed class Fixture : IDisposable
    {
        private readonly string _root = Path.Combine(
            Path.GetTempPath(),
            "vibetable-workspace-product-" + Guid.NewGuid().ToString("N"));
        private readonly WorkspaceSessionManager _brokerSessions;

        public Fixture(IWorkspacePathPicker? picker = null, WorkspaceRegistryTopologyTestContext? topology = null)
        {
            Directory.CreateDirectory(_root);
            var registry = topology?.Registry ?? new WorkspaceRegistry(_root);
            _brokerSessions = new WorkspaceSessionManager(
                registry,
                new UnusedRuntimeFactory());
            WorkspaceProviderPolicy policy = topology?.Policy ?? WorkspaceProviderPolicy.CreateForTests(
                new Dictionary<WorkspaceStorageKind, bool>
                {
                    [WorkspaceStorageKind.Fixed] = true,
                },
                (_, _, _) => throw new InvalidOperationException("unused probe"));
            var snapshots = new SnapshotPackageBroker(
                () => throw new InvalidOperationException("unused sidecar"),
                () => throw new InvalidOperationException("unused backend"),
                policy,
                registry,
                _brokerSessions,
                _root);
            var storage = new WorkspaceStorageBroker(
                registry,
                _brokerSessions,
                policy,
                _root);
            Session = new FakeSessionPort();
            Reply = new FakeReply();
            Host = new FakeHost();
            RegistryTopology = new FakeRegistryTopology();
            ReplicaStatus = new FakeReplicaStatus();
            Bootstrap = new FakeBootstrap();
            Controller = new WorkspaceProductController(
                Reply,
                Host,
                Session,
                RegistryTopology,
                ReplicaStatus,
                Bootstrap,
                new WorkspacePathGrantStore(picker ?? new NullPathPicker()),
                snapshots,
                storage);
        }

        public WorkspaceProductController Controller { get; }
        public FakeSessionPort Session { get; }
        public FakeReply Reply { get; }
        public FakeHost Host { get; }
        public FakeRegistryTopology RegistryTopology { get; }
        public FakeReplicaStatus ReplicaStatus { get; }
        public FakeBootstrap Bootstrap { get; }

        public void Dispose()
        {
            Controller.DisposeAsync().AsTask().GetAwaiter().GetResult();
            _brokerSessions.DisposeAsync().AsTask().GetAwaiter().GetResult();
            try { Directory.Delete(_root, recursive: true); } catch { }
        }
    }

    private sealed class FakeSessionPort : IWorkspaceProductSessionPort
    {
        public WorkspaceSessionV2 CurrentSession { get; set; } = ClosedSession();
        public WorkspaceRegistryEntryV2? CurrentWorkspace { get; set; }
        public WorkspaceV2HttpGateway? Gateway { get; set; }
        public WorkspaceV2HttpGateway? CurrentGateway => Gateway;
        public WorkspaceRequestEpochLease? Lease { get; set; }
        public bool LeaseCurrent { get; set; } = true;
        public WorkspaceV2SidecarCapabilities? Capabilities { get; set; }
        public WorkspaceV2SidecarCapabilities? CurrentCapabilities => Capabilities;
        public bool CaptureCurrentSession { get; set; }
        public bool TryCapture(
            WorkspaceWireScope? scope,
            out WorkspaceRequestEpochLease? lease)
        {
            if (!CaptureCurrentSession)
            {
                lease = Lease;
                return lease is not null;
            }
            lease = null;
            if (scope is null || scope.Scope != "workspace" ||
                CurrentSession.WorkspaceId != scope.WorkspaceId ||
                CurrentSession.SessionEpoch != scope.SessionEpoch ||
                CurrentSession.State is not (
                    WorkspaceSessionState.OpenedReadOnly or
                    WorkspaceSessionState.OpenedWritable or
                    WorkspaceSessionState.OpenedProvisional) ||
                CurrentSession.Phase != WorkspaceSessionPhase.Idle)
                return false;
            lease = new WorkspaceRequestEpochLease(
                scope,
                CancellationToken.None,
                () => { });
            return true;
        }

        public bool TryAdmitLifecycleRequest(WorkspaceWireScope? scope) => false;
        public bool IsCurrent(WorkspaceRequestEpochLease? lease) => LeaseCurrent;
        public ulong ReserveHostSequence(Guid workspaceId, ulong sessionEpoch) => 1;

        public Task<WorkspaceSessionV2> OpenAsync(
            Guid workspaceId,
            WorkspaceOpenMode mode,
            bool switching,
            CancellationToken cancellationToken)
            => throw new InvalidOperationException("controller must use topology port");

        public Task<WorkspaceSessionV2> CloseAsync(
            string reason,
            CancellationToken cancellationToken) => Task.FromResult(CurrentSession);

        public Action<string, Guid, ulong>? OnRestart { get; set; }

        public Task<WorkspaceSessionV2> RestartAfterRestoreAsync(
            Guid workspaceId,
            ulong sessionEpoch,
            CancellationToken cancellationToken)
        {
            OnRestart?.Invoke("snapshot.applyRestore", workspaceId, sessionEpoch);
            return Task.FromResult(CurrentSession);
        }

        public Task<WorkspaceSessionV2> RestartAfterHostMaintenanceAsync(
            Guid workspaceId,
            ulong sessionEpoch,
            CancellationToken cancellationToken)
        {
            OnRestart?.Invoke("repository.applyKeyRotation", workspaceId, sessionEpoch);
            return Task.FromResult(CurrentSession);
        }
    }

    private sealed class FakeReply : IWorkspaceProductReplySink
    {
        public List<JsonElement> Responses { get; } = [];
        public List<string?> RequestIds { get; } = [];
        public List<(string Type, JsonElement Payload)> Notifications { get; } = [];

        public void PostNotification(string type, object? payload) =>
            Notifications.Add((type, JsonSerializer.SerializeToElement(payload)));

        public void PostWorkspaceV2Response(
            string? requestId,
            object payload,
            JsonElement wire)
        {
            RequestIds.Add(requestId);
            Responses.Add(JsonSerializer.SerializeToElement(payload));
        }

        public void PostWorkspaceV2Event(object payload, JsonElement wire) =>
            Notifications.Add((
                "workspace.v2.event",
                JsonSerializer.SerializeToElement(payload)));
    }

    private sealed class FakeHost : IWorkspaceProductHost
    {
        public bool IsRendererReady => true;
        public bool IsClosing => false;
        public bool HasDocumentWorkspace => false;
        public int Scheduled { get; private set; }
        public int OpenProductWorkspaceCalls { get; private set; }

        public void Schedule(Action action)
        {
            Scheduled++;
            action();
        }

        public void OpenProductWorkspaceWhenReady() => OpenProductWorkspaceCalls++;
        internal bool RecordErrors { get; set; }
        internal string? LastError { get; private set; }
        public void WriteError(string message)
        {
            if (!RecordErrors) Assert.Fail(message);
            LastError = message;
        }
    }

    private sealed class FakeRegistryTopology : IWorkspaceRegistryTopologyController
    {
        public (Guid WorkspaceId, bool Switching)? LastOpen { get; private set; }
        public Func<Guid, WorkspaceOpenMode, bool, CancellationToken,
            Task<WorkspaceSessionV2>> Open
        { get; set; } =
            (_, _, _, _) => throw new InvalidOperationException("open not configured");

        public Task<WorkspaceRegistryDispatchResult> DispatchAsync(
            string method,
            JsonElement parameters,
            Guid operationId,
            CancellationToken cancellationToken) =>
            Task.FromResult(new WorkspaceRegistryDispatchResult(new { }));

        public Task<WorkspaceSessionV2> OpenAsync(
            Guid workspaceId,
            WorkspaceOpenMode mode,
            bool switching,
            CancellationToken cancellationToken)
        {
            LastOpen = (workspaceId, switching);
            return Open(workspaceId, mode, switching, cancellationToken);
        }
    }

    private sealed class FakeReplicaStatus : IWorkspaceReplicaStatusController
    {
        public WorkspaceSessionV2? LastBound { get; private set; }
        public Func<Guid, ulong, CancellationToken, Task> Refresh { get; set; } =
            (_, _, _) => Task.CompletedTask;

        public void Bind(WorkspaceSessionV2 session) => LastBound = session;

        public Task RefreshNowAsync(
            Guid workspaceId,
            ulong sessionEpoch,
            CancellationToken cancellationToken) => Refresh(workspaceId, sessionEpoch, cancellationToken);

        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }

    private sealed class FakeBootstrap : IWorkspaceBootstrapPublisher
    {
        public int PostCount { get; private set; }

        public void Post() => PostCount++;
    }

    private sealed class NullPathPicker : IWorkspacePathPicker
    {
        public string? PickWorkspaceRoot() => null;
        public Func<string?>? SnapshotExport { get; set; }
        public string? PickSnapshotExportTarget() => SnapshotExport?.Invoke();
        public string? PickSnapshotImportSource() => null;
        public string? PickSnapshotExtractTarget() => null;
        public string? PickFileUpgradeSource() => null;
    }

    private sealed class UnusedRuntimeFactory : IWorkspaceRuntimeFactory
    {
        public IWorkspaceRuntime Create(
            WorkspaceRegistryEntryV2 workspace,
            ulong sessionEpoch) => throw new InvalidOperationException("unused runtime");
    }

    private sealed class RecordingHandler(
        Func<HttpRequestMessage, HttpResponseMessage> responder)
        : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken) => Task.FromResult(responder(request));
    }
}
