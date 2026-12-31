using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using VibeTable.Contracts;
using VibeTable.Desktop.Services;
using VibeTable.Infrastructure.PocketBase;
using VibeTable.Infrastructure.Rpc;
using VibeTable.Infrastructure.Workspace;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class WorkspaceSessionEnvelopeFilterTests
{
    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task Review15OnlyAdmittedSelectionCanRetireCurrentRecoveryQuery(bool staleSelection)
    {
        using var fixture = new SessionFixture();
        var first = fixture.AddWorkspace("旧", "Old");
        var second = fixture.AddWorkspace("当前", "Current");
        var oldSession = await fixture.Manager.OpenAsync(first.WorkspaceId, WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        var current = await fixture.Manager.SwitchAsync(second.WorkspaceId, WorkspaceOpenMode.Writable);
        var terminal = new TaskCompletionSource<UpdateCellResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        var gateway = new FakeTableRpcGateway { PendingUpdateCell = terminal };
        gateway.DatabaseOpenResults["fixture"] = new DatabaseOpenResult(["records", "other"], [], TestDisplayNames.For("records", "other"));
        gateway.CursorOpenResults["records"] = new TablePage("records", [], [], 0, 100, 0, "remote");
        gateway.SelectionProjectionResults["other"] = new TableSelectionProjection(new TablePage("other", [], [], 0, 100, 0, "remote"),
            new EditSchemaResult("other", "sr", "rowKey", true, false, []));
        var workspace = new TableWorkspaceService(gateway); await workspace.OpenDatabaseAsync("fixture");
        var sink = new FakeWebReplySink();
        var time = new ManualTimeProvider();
        using var dispatcher = new WorkspaceRequestDispatcher(workspace, new FakeDatabasePicker(null), sink,
            new GridStateCoordinator(gateway, _ => { }, time), sessionEnvelopeFilter: filter);
        Task write = dispatcher.DispatchAsyncForTesting(new RoutedWebRequest("table.updateCellRequested", "write", JsonSerializer.SerializeToElement(new {
            table = "records", rowKey = "r", column = "name", oldValue = "before", newValue = "after", schemaRevision = "sr",
        }), "", ScopeFor(current, 1)));
        Task query = dispatcher.DispatchAsyncForTesting(new RoutedWebRequest("table.queryRequested", "query", JsonSerializer.SerializeToElement(new {
            table = "records", query = new { },
        }), "", ScopeFor(current, 2)));
        try
        {
            Assert.IsFalse(query.IsCompleted); Assert.HasCount(0, gateway.RawViewQueries);
            await dispatcher.DispatchAsyncForTesting(new RoutedWebRequest("table.selected", "selection",
                JsonSerializer.SerializeToElement(new { table = "other" }), "", ScopeFor(staleSelection ? oldSession : current, 3)));
            if (staleSelection)
                Assert.AreEqual("BAD_WORKSPACE_SCOPE", JsonSerializer.SerializeToElement(sink.Replies.Single(reply => reply.RequestId == "selection").Payload).GetProperty("code").GetString());
        }
        finally
        {
            terminal.TrySetResult(new UpdateCellResult("r", "name", "after", new Dictionary<string, object?> { ["rowKey"] = "r", ["name"] = "after" }, new MutationRevision("s", "sr", 2)));
            // QA owns the scheduler/hang boundary; the test only orders stages.
            await write;
            if (staleSelection)
            {
                // The debounce registers only after the asynchronous barrier releases.
                await time.WaitForScheduledTimersAsync(1);
                time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
            }
            await query;
        }
        var result = sink.Replies.Single(reply => reply.RequestId == "query");
        Assert.AreEqual(staleSelection ? "table.pageLoaded" : "operation.failed", result.Type);
        if (!staleSelection)
            Assert.AreEqual("QUERY_CANCELLED", JsonSerializer.SerializeToElement(result.Payload).GetProperty("code").GetString());
    }
    [TestMethod]
    public async Task ReserveHostSequenceForARetiredEpochThrowsTheDiagnosticsReadFailure()
    {
        // Reproduces the runtime-info read failure: MainWindow.Diagnostics reads
        // the current session, then reserves a host sequence on that epoch.
        // After close/switch retires the epoch this exact call throws and used
        // to fail the whole diagnostics bundle (DIAGNOSTICS_BUILD_FAILED).
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 entry = fixture.AddWorkspace("诊断", "Diagnostics");
        WorkspaceSessionV2 opened =
            await fixture.Manager.OpenAsync(entry.WorkspaceId, WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        Assert.AreEqual(1UL, filter.ReserveHostSequence(
            opened.WorkspaceId!.Value, opened.SessionEpoch));

        await fixture.Manager.CloseAsync("diagnostics-regression");

        try
        {
            filter.ReserveHostSequence(opened.WorkspaceId!.Value, opened.SessionEpoch);
            Assert.Fail("retired epoch reservation must throw");
        }
        catch (InvalidOperationException) { }
    }

    [TestMethod]
    public async Task RecoveryReadLeaseRetiresDuringDrainButSentWriteKeepsItsLeaseUntilTerminal()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 entry = fixture.AddWorkspace("写入", "Mutation");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(entry.WorkspaceId, WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        var terminal = new TaskCompletionSource<UpdateCellResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        var gateway = new FakeTableRpcGateway { PendingUpdateCell = terminal };
        var sink = new FakeWebReplySink();
        using var dispatcher = new WorkspaceRequestDispatcher(new TableWorkspaceService(gateway), new FakeDatabasePicker(null), sink,
            new GridStateCoordinator(gateway, _ => { }), sessionEnvelopeFilter: filter);
        Task write = dispatcher.DispatchAsyncForTesting(new RoutedWebRequest("table.updateCellRequested", "write", JsonSerializer.SerializeToElement(new {
            table = "records", rowKey = "r", column = "name", oldValue = "before", newValue = "after", schemaRevision = "sr",
        }), "", ScopeFor(opened, sequence: 2)));
        Task query = dispatcher.DispatchAsyncForTesting(new RoutedWebRequest("table.queryRequested", "recovery", JsonSerializer.SerializeToElement(new {
            table = "records", query = new { },
        }), "", ScopeFor(opened, sequence: 3)));
        Task drain = filter.DrainAsync(entry.WorkspaceId, opened.SessionEpoch, CancellationToken.None);
        await query.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.IsFalse(drain.IsCompleted, "cancelling a read must not pretend the sent write was cancelled");
        Assert.HasCount(0, gateway.RawViewQueries);
        terminal.SetResult(new UpdateCellResult("r", "name", "after", new Dictionary<string, object?> { ["rowKey"] = "r", ["name"] = "after" }, new MutationRevision("s", "sr", 2)));
        await write; await drain.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.IsFalse(sink.Replies.Any(reply => reply.Type == "table.pageLoaded"));
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task GridQueryDispatcherDrainsEpochBeforeIgnoringLateRead(bool fails)
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 entry = fixture.AddWorkspace("查询", "Query");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(entry.WorkspaceId, WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        var pending = new TaskCompletionSource<TablePage>();
        var gateway = new FakeTableRpcGateway { CursorOpenOverride = (_, _, _) => pending.Task };
        var time = new ManualTimeProvider();
        var notifications = new List<TableNotification>();
        var sink = new FakeWebReplySink();
        using var dispatcher = new WorkspaceRequestDispatcher(
            new TableWorkspaceService(gateway), new FakeDatabasePicker(null), sink,
            new GridStateCoordinator(gateway, notifications.Add, time), sessionEnvelopeFilter: filter);
        using var payload = JsonDocument.Parse("""{"table":"records","query":{}}""");
        Task request = dispatcher.DispatchAsyncForTesting(new RoutedWebRequest(
            "table.queryRequested", "old-query", payload.RootElement, string.Empty,
            ScopeFor(opened, sequence: 3)));
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        Assert.AreEqual(1, gateway.QueryWindowCalls.Count);

        Task drain = filter.DrainAsync(entry.WorkspaceId, opened.SessionEpoch, CancellationToken.None);
        await request.WaitAsync(TimeSpan.FromSeconds(2));
        await drain.WaitAsync(TimeSpan.FromSeconds(2));
        if (fails) pending.SetException(new InvalidOperationException("retired query failed"));
        else pending.SetResult(new TablePage("records", [], [], 0, 100, 0, "remote"));

        Assert.AreEqual(0, sink.Replies.Count);
        Assert.AreEqual(0, notifications.Count);
        await dispatcher.DispatchAsyncForTesting(new RoutedWebRequest(
            "table.queryRequested", "retired-query", payload.RootElement, string.Empty,
            ScopeFor(opened, sequence: 4)));
        Assert.AreEqual(1, gateway.QueryWindowCalls.Count);
        StringAssert.Contains(JsonSerializer.Serialize(sink.Replies.Single().Payload), "BAD_WORKSPACE_SCOPE");
    }

    [TestMethod]
    public async Task DrainRetiresRecoveringUncorrelatedQueryWithoutLateDelivery()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 entry = fixture.AddWorkspace("查询", "Query");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(entry.WorkspaceId, WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        var page = new TablePage("records", [], [], 0, 100, 0, "remote");
        int calls = 0;
        var gateway = new FakeTableRpcGateway
        {
            CursorOpenOverride = (_, _, _) => ++calls == 1
                ? Task.FromException<TablePage>(new BackendUnavailableException(
                    "The host Product RPC binding is no longer current."))
                : Task.FromResult(page),
        };
        var time = new ManualTimeProvider();
        var notifications = new List<TableNotification>();
        var sink = new FakeWebReplySink();
        using var dispatcher = new WorkspaceRequestDispatcher(
            new TableWorkspaceService(gateway), new FakeDatabasePicker(null), sink,
            new GridStateCoordinator(gateway, notifications.Add, time), sessionEnvelopeFilter: filter);
        using var payload = JsonDocument.Parse("""{"table":"records","query":{}}""");
        Task request = dispatcher.DispatchAsyncForTesting(new RoutedWebRequest(
            "table.queryRequested", null, payload.RootElement, string.Empty,
            ScopeFor(opened, sequence: 3)));
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        Assert.AreEqual(1, gateway.QueryWindowCalls.Count);

        Task drain = filter.DrainAsync(entry.WorkspaceId, opened.SessionEpoch, CancellationToken.None);
        await request.WaitAsync(TimeSpan.FromSeconds(2));
        await drain.WaitAsync(TimeSpan.FromSeconds(2));
        time.Advance(TimeSpan.FromMilliseconds(250));

        Assert.AreEqual(1, calls,
            "A retired epoch must not retry the recovering notify read.");
        Assert.AreEqual(0, sink.Replies.Count, "No late success may be delivered.");
        Assert.AreEqual(0, notifications.Count, "No late failure may be delivered.");
    }

    [TestMethod]
    public async Task HostAdmissionAtomicallyReservesSequenceAndEpochLease()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("一号", "One");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId,
            WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);

        Assert.IsTrue(filter.TryCaptureHost(
            opened.WorkspaceId!.Value,
            opened.SessionEpoch,
            Guid.NewGuid(),
            out WorkspaceRequestEpochLease? firstLease));
        Assert.IsNotNull(firstLease);
        Assert.AreEqual((ulong)1, firstLease.Scope.Sequence);
        Assert.IsTrue(filter.TryCaptureHost(
            opened.WorkspaceId.Value,
            opened.SessionEpoch,
            Guid.NewGuid(),
            out WorkspaceRequestEpochLease? secondLease));
        Assert.IsNotNull(secondLease);
        Assert.AreEqual((ulong)2, secondLease.Scope.Sequence);
        firstLease.Dispose();
        secondLease.Dispose();
    }

    [TestMethod]
    public async Task SwitchDrainsInflightRequestBeforeProtectionSnapshot()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("一号", "One");
        WorkspaceRegistryEntryV2 second = fixture.AddWorkspace("二号", "Two");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId,
            WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        fixture.Manager.SetRequestDrainHook(filter);
        WorkspaceWireScope scope = ScopeFor(opened, sequence: 3);

        Assert.IsTrue(filter.TryCapture(scope, out WorkspaceRequestEpochLease? lease));
        Assert.IsNotNull(lease);
        Assert.IsFalse(lease.CancellationToken.IsCancellationRequested);

        using var cancellation = new CancellationTokenSource();
        Task<WorkspaceSessionV2> switchTask = fixture.Manager.SwitchAsync(
            second.WorkspaceId,
            WorkspaceOpenMode.Writable,
            cancellation.Token);
        try
        {
            await WaitUntilAsync(() => lease.CancellationToken.IsCancellationRequested);
            Assert.IsFalse(fixture.Protection.Entered.IsCompleted);
            Assert.IsFalse(switchTask.IsCompleted);
            lease.Dispose();

            // The contract is drain-before-protection, not a two-second budget
            // for the thread pool to schedule an intermediate continuation.
            // The QA stage owns the existing process-tree timeout boundary.
            WorkspaceSessionV2 switched = await switchTask;
            Assert.AreEqual(1, fixture.Protection.CallCount);
            Assert.AreEqual(second.WorkspaceId, switched.WorkspaceId);
            Assert.IsTrue(lease.CancellationToken.IsCancellationRequested);
            Assert.IsFalse(filter.IsCurrent(lease));
            Assert.IsFalse(filter.TryCapture(scope, out _));
        }
        finally
        {
            lease.Dispose();
            cancellation.Cancel();
            try
            {
                await switchTask;
            }
            catch (OperationCanceledException) when (cancellation.IsCancellationRequested)
            {
                // Only observe cancellation requested by this test's cleanup.
            }
        }
    }

    [TestMethod]
    public async Task AcceptsBoundedOutOfOrderButRejectsDuplicateOrStaleSequence()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("一号", "One");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId,
            WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);

        Assert.IsTrue(filter.TryCapture(ScopeFor(opened, 5), out _));
        Assert.IsFalse(filter.TryCapture(ScopeFor(opened, 5), out _));
        Assert.IsTrue(filter.TryCapture(ScopeFor(opened, 4), out _));
        Assert.IsTrue(filter.TryCapture(ScopeFor(opened, 6), out _));
        Assert.IsTrue(filter.TryCapture(ScopeFor(opened, 1_048_578), out _));
        Assert.IsFalse(filter.TryCapture(ScopeFor(opened, 1), out _));
    }

    [TestMethod]
    public async Task DrainCancelsAndWaitsForEveryEpochLease()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("一号", "One");
        WorkspaceRegistryEntryV2 second = fixture.AddWorkspace("二号", "Two");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId,
            WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        fixture.Manager.SetRequestDrainHook(filter);
        Assert.IsTrue(filter.TryCapture(
            ScopeFor(opened, 1),
            out WorkspaceRequestEpochLease? lease));
        Assert.IsNotNull(lease);

        Task<WorkspaceSessionV2> switching = fixture.Manager.SwitchAsync(
            second.WorkspaceId,
            WorkspaceOpenMode.Writable);
        await WaitUntilAsync(
            () => lease.CancellationToken.IsCancellationRequested);
        Assert.IsFalse(switching.IsCompleted);

        lease.Dispose();
        // As in SwitchDrainsInflightRequestBeforeProtectionSnapshot, QA bounds completion.
        WorkspaceSessionV2 result = await switching;
        Assert.AreEqual(second.WorkspaceId, result.WorkspaceId);
    }

    [TestMethod]
    public async Task LifecycleSwitchDoesNotWaitOnItsOwnEnvelope()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("一号", "One");
        WorkspaceRegistryEntryV2 second = fixture.AddWorkspace("二号", "Two");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId,
            WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        fixture.Manager.SetRequestDrainHook(filter);

        Assert.IsTrue(filter.TryAdmitLifecycleRequest(
            ScopeFor(opened, sequence: 1)));
        WorkspaceSessionV2 switched = await fixture.Manager.SwitchAsync(
                second.WorkspaceId,
                WorkspaceOpenMode.Writable)
            .WaitAsync(TimeSpan.FromSeconds(2));

        Assert.AreEqual(second.WorkspaceId, switched.WorkspaceId);
    }

    [TestMethod]
    public async Task LifecycleCloseWaitsForOtherInflightButNotItsOwnEnvelope()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("一号", "One");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId,
            WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        fixture.Manager.SetRequestDrainHook(filter);
        Assert.IsTrue(filter.TryCapture(
            ScopeFor(opened, sequence: 1),
            out WorkspaceRequestEpochLease? inflight));
        Assert.IsNotNull(inflight);
        Assert.IsTrue(filter.TryAdmitLifecycleRequest(
            ScopeFor(opened, sequence: 2)));

        Task<WorkspaceSessionV2> closing =
            fixture.Manager.CloseAsync("lifecycle-test");
        await WaitUntilAsync(
            () => inflight.CancellationToken.IsCancellationRequested);
        Assert.IsFalse(closing.IsCompleted);

        inflight.Dispose();
        // As in SwitchDrainsInflightRequestBeforeProtectionSnapshot, QA bounds completion.
        WorkspaceSessionV2 closed = await closing;
        Assert.AreEqual(WorkspaceSessionState.Closed, closed.State);
    }

    [TestMethod]
    public async Task FieldRecycleBinResponseSettlesAsStaleAfterWorkspaceSwitch()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("一号", "One");
        WorkspaceRegistryEntryV2 second = fixture.AddWorkspace("二号", "Two");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId,
            WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        var transport = new ControlledQueryTransport();
        await using var client = new JsonRpcClient(transport);
        using var gateway = new JsonRpcProductDataGateway(client);
        var sink = new FakeWebReplySink();
        var dispatcher = CreateDispatcher(sink, filter);
        dispatcher.SetProductDataGateway(gateway);
        var started = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var response = new TaskCompletionSource<ProductSidecarForwardResult>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        ProductSidecarForwardCall? forwarded = null;
        var sidecar = new ControlledProductSidecarForwarder((call, _) =>
        {
            forwarded = call;
            started.TrySetResult();
            return response.Task;
        });
        dispatcher.SetProductSidecarForwarder(sidecar);

        using var settingsParams = JsonDocument.Parse(
            """{"tableId":"tbl_records"}""");
        WorkspaceWireScope scope = ScopeFor(opened, 1);
        Task dispatch = dispatcher.DispatchAsyncForTesting(new RoutedWebRequest(
            "field.recycleBin.list", "old-response", settingsParams.RootElement.Clone(), string.Empty,
            scope, WireFor(scope)));
        try
        {
            await started.Task.WaitAsync(TimeSpan.FromSeconds(2));
            await fixture.Manager.SwitchAsync(
                second.WorkspaceId,
                WorkspaceOpenMode.Writable);
            response.SetResult(new ProductSidecarSuccess(
                forwarded!.Wire.Clone(),
                JsonSerializer.SerializeToElement(new
                {
                    contract = "vibetable.schema.v2", fields = Array.Empty<object>(),
                })));
        }
        finally
        {
            response.TrySetResult(new ProductSidecarSuccess(
                WireFor(scope),
                JsonSerializer.SerializeToElement(new
                {
                    contract = "vibetable.schema.v2", fields = Array.Empty<object>(),
                })));
            // As in SwitchDrainsInflightRequestBeforeProtectionSnapshot, QA bounds completion.
            await dispatch;
        }
        AssertRetiredReply(sink, "old-response");
        Assert.AreEqual(1, sink.Replies.Count);
        Assert.AreEqual(1, sidecar.CallCount);
        Assert.AreEqual(0, transport.WriteCount);
    }

    [TestMethod]
    [DataRow("query.page")]
    [DataRow("lookup.valuePage")]
    [DataRow("relation.searchTargets")]
    [DataRow("relation.previewDelta")]
    [DataRow("field.settings.describe")]
    [DataRow("lookup.query")]
    [DataRow("query.validateSnapshot")]
    public async Task GoRouteSettlesEpochCancellationWithoutSuccess(string method)
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("一号", "One");
        WorkspaceRegistryEntryV2 second = fixture.AddWorkspace("二号", "Two");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId,
            WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        fixture.Manager.SetRequestDrainHook(filter);
        var started = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var cancelled = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var sidecar = new ControlledProductSidecarForwarder(async (call, token) =>
        {
            using CancellationTokenRegistration registration = token.Register(
                () => cancelled.TrySetResult());
            started.TrySetResult();
            // The observer also wakes the forwarder so it cannot be disposed before it signals.
            await cancelled.Task;
            token.ThrowIfCancellationRequested();
            return new ProductSidecarSuccess(
                call.Wire.Clone(),
                JsonSerializer.SerializeToElement(new { rows = Array.Empty<object>() }));
        });
        var sink = new FakeWebReplySink();
        var controller = new ProductDataRequestController(
            sink,
            ProductRpcRouteSelector.Default,
            sessionEnvelopeFilter: filter);
        controller.SetProductSidecarForwarder(sidecar);
        Task dispatch = controller.DispatchAsync(
            GoReadRequest(method, "go-cancel", ScopeFor(opened, 1)));
        Task switching = Task.CompletedTask;
        try
        {
            await started.Task.WaitAsync(TimeSpan.FromSeconds(2));
            switching = fixture.Manager.SwitchAsync(
                second.WorkspaceId,
                WorkspaceOpenMode.Writable);
            await cancelled.Task.WaitAsync(TimeSpan.FromSeconds(2));
        }
        finally
        {
            cancelled.TrySetCanceled();
            await Task.WhenAll(dispatch, switching);
        }

        Assert.AreEqual(1, sidecar.CallCount);
        AssertRetiredReply(sink, "go-cancel");
    }

    [TestMethod]
    [DataRow("query.page")]
    [DataRow("lookup.valuePage")]
    [DataRow("relation.searchTargets")]
    [DataRow("relation.previewDelta")]
    [DataRow("field.settings.describe")]
    [DataRow("lookup.query")]
    [DataRow("query.validateSnapshot")]
    public async Task GoRouteSettlesLateResultWhenForwarderIgnoresEpochCancellation(string method)
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("一号", "One");
        WorkspaceRegistryEntryV2 second = fixture.AddWorkspace("二号", "Two");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId,
            WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        fixture.Manager.SetRequestDrainHook(filter);
        var started = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var cancelled = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var response = new TaskCompletionSource<ProductSidecarForwardResult>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        CancellationTokenRegistration registration = default;
        var sidecar = new ControlledProductSidecarForwarder((_, token) =>
        {
            registration = token.Register(() => cancelled.TrySetResult());
            started.TrySetResult();
            return response.Task;
        });
        var sink = new FakeWebReplySink();
        var controller = new ProductDataRequestController(
            sink,
            ProductRpcRouteSelector.Default,
            sessionEnvelopeFilter: filter);
        controller.SetProductSidecarForwarder(sidecar);
        RoutedWebRequest request = GoReadRequest(
            method, "go-late",
            ScopeFor(opened, 1));
        var lateSuccess = new ProductSidecarSuccess(
            request.Wire.Clone(),
            method == "field.settings.describe"
                ? ProductDataSidecarRoutingTests.FieldSettingsResult()
                : JsonSerializer.SerializeToElement(new { rows = Array.Empty<object>() }));
        Task dispatch = controller.DispatchAsync(request);
        Task<WorkspaceSessionV2>? switching = null;
        try
        {
            await started.Task.WaitAsync(TimeSpan.FromSeconds(2));

            switching = fixture.Manager.SwitchAsync(
                second.WorkspaceId,
                WorkspaceOpenMode.Writable);
            await cancelled.Task.WaitAsync(TimeSpan.FromSeconds(2));
            Assert.IsFalse(switching.IsCompleted,
                "The late reply must settle while the retired epoch still blocks the switch.");
            response.SetResult(lateSuccess);
            await dispatch;
            WorkspaceSessionV2 current = await switching;

            Assert.AreEqual(1, sidecar.CallCount);
            AssertRetiredReply(sink, "go-late");
            if (method == "query.validateSnapshot")
            {
                var replacement = new ControlledProductSidecarForwarder((call, _) =>
                    Task.FromResult<ProductSidecarForwardResult>(new ProductSidecarSuccess(
                        call.Wire.Clone(), JsonSerializer.SerializeToElement(new
                        {
                            valid = true, currentDataRevision = 7, currentSchemaRevision = "schema-1",
                        }))));
                controller.SetProductSidecarForwarder(replacement);
                await controller.DispatchAsync(GoReadRequest(method, "snapshot-current", ScopeFor(current, 1)));
                Assert.AreEqual(1, replacement.CallCount);
                Assert.AreEqual(1, sidecar.CallCount);
                FakeWebReplySink.Reply currentReply = sink.Replies.Single(reply => reply.RequestId == "snapshot-current");
                Assert.AreEqual(method, currentReply.Type);
                Assert.IsTrue(JsonSerializer.SerializeToElement(currentReply.Payload).GetProperty("valid").GetBoolean());
                AssertRetiredReply(sink, "go-late");
            }
        }
        finally
        {
            try
            {
                response.TrySetResult(lateSuccess);
                try
                {
                    await dispatch;
                }
                finally
                {
                    if (switching is not null)
                    {
                        await switching;
                    }
                }
            }
            finally
            {
                registration.Dispose();
            }
        }
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task CalendarReadRetiresWithoutReplyBeforeRuntimeDrain(bool lateResult)
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("Calendar A", "CalendarA");
        WorkspaceRegistryEntryV2 second = fixture.AddWorkspace("Calendar B", "CalendarB");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(first.WorkspaceId, WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        fixture.Manager.SetRequestDrainHook(filter);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var cancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var response = new TaskCompletionSource<ProductSidecarForwardResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        var sidecar = new ControlledProductSidecarForwarder(async (call, token) =>
        {
            using var registration = token.Register(() =>
            {
                cancelled.TrySetResult();
                if (!lateResult) response.TrySetCanceled(token);
            });
            started.TrySetResult();
            return await response.Task;
        });
        var sink = new FakeWebReplySink();
        var controller = new ProductDataRequestController(sink, sessionEnvelopeFilter: filter);
        controller.SetProductSidecarForwarder(sidecar);
        RoutedWebRequest request = GoQueryRequest("calendar-retired", ScopeFor(opened, 1)) with
        {
            Type = "settings.readWorkCalendar",
            Payload = JsonSerializer.SerializeToElement(new { }),
        };
        Task dispatch = controller.DispatchAsync(request);
        await started.Task.WaitAsync(TimeSpan.FromSeconds(2));
        Task<WorkspaceSessionV2> switching = fixture.Manager.SwitchAsync(second.WorkspaceId, WorkspaceOpenMode.Writable);
        await cancelled.Task.WaitAsync(TimeSpan.FromSeconds(2));
        response.TrySetResult(new ProductSidecarSuccess(request.Wire.Clone(),
            JsonSerializer.SerializeToElement(new { overrides = Array.Empty<object>(), revision = "old" })));
        await dispatch;
        WorkspaceSessionV2 current = await switching;
        Assert.AreEqual(1, sidecar.CallCount);
        Assert.AreEqual(0, sink.Replies.Count);
        controller.SetProductSidecarForwarder(new ControlledProductSidecarForwarder((call, _) =>
            Task.FromResult<ProductSidecarForwardResult>(new ProductSidecarSuccess(call.Wire.Clone(),
                JsonSerializer.SerializeToElement(new { overrides = Array.Empty<object>(), revision = "current" })))));
        await controller.DispatchAsync(GoQueryRequest("calendar-current", ScopeFor(current, 1)) with
        {
            Type = "settings.readWorkCalendar",
            Payload = request.Payload,
        });
        Assert.AreEqual("settings.readWorkCalendar", sink.Replies.Single().Type);
    }

    [TestMethod]
    public async Task FailedSwitchCancelsOldLeaseAndAcceptsRolledBackEpoch()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("一号", "One");
        WorkspaceRegistryEntryV2 second = fixture.AddWorkspace("二号", "Two");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId,
            WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        Assert.IsTrue(filter.TryCapture(
            ScopeFor(opened, 1),
            out WorkspaceRequestEpochLease? oldLease));
        fixture.RuntimeFactory.FailNextStartFor = second.WorkspaceId;

        WorkspaceSwitchException error =
            await Assert.ThrowsExactlyAsync<WorkspaceSwitchException>(
                () => fixture.Manager.SwitchAsync(
                    second.WorkspaceId,
                    WorkspaceOpenMode.Writable));

        Assert.IsNotNull(oldLease);
        Assert.IsTrue(oldLease.CancellationToken.IsCancellationRequested);
        Assert.AreEqual(first.WorkspaceId, error.RolledBackSession.WorkspaceId);
        Assert.IsTrue(
            error.RolledBackSession.SessionEpoch > opened.SessionEpoch);
        Assert.IsTrue(filter.TryCapture(
            ScopeFor(error.RolledBackSession, 2),
            out WorkspaceRequestEpochLease? rollbackLease));
        Assert.IsTrue(filter.IsCurrent(rollbackLease));
    }

    [TestMethod]
    public async Task GoQueryDoesNotReplayOldEpochFailureOnReplacementForwarder()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("一号", "One");
        WorkspaceRegistryEntryV2 second = fixture.AddWorkspace("二号", "Two");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId, WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var response = new TaskCompletionSource<ProductSidecarForwardResult>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var oldForwarder = new ControlledProductSidecarForwarder((_, _) =>
        {
            started.TrySetResult();
            return response.Task;
        });
        var replacement = new ControlledProductSidecarForwarder((_, _) =>
            throw new InvalidOperationException("Old epoch request must not be replayed"));
        var python = new CountingQueryTransport();
        await using var client = new JsonRpcClient(python);
        using var gateway = new JsonRpcProductDataGateway(client);
        var sink = new FakeWebReplySink();
        var controller = new ProductDataRequestController(sink, sessionEnvelopeFilter: filter);
        controller.SetGateway(gateway);
        controller.SetProductSidecarForwarder(oldForwarder);
        RoutedWebRequest request = GoQueryRequest("stale-retry", ScopeFor(opened, 1));

        Task dispatch = controller.DispatchAsync(request);
        await started.Task.WaitAsync(TimeSpan.FromSeconds(2));
        await fixture.Manager.SwitchAsync(second.WorkspaceId, WorkspaceOpenMode.Writable);
        controller.SetProductSidecarForwarder(replacement);
        response.SetException(new BackendUnavailableException("Old sidecar unavailable"));
        // As in SwitchDrainsInflightRequestBeforeProtectionSnapshot, QA bounds completion.
        await dispatch;

        Assert.AreEqual(1, oldForwarder.CallCount);
        Assert.IsTrue(JsonElement.DeepEquals(request.Wire, oldForwarder.Calls.Single().Wire));
        Assert.AreEqual(0, replacement.CallCount);
        Assert.AreEqual(0, python.WriteCount);
        AssertRetiredReply(sink, "stale-retry");
    }

    [TestMethod]
    public async Task ReadOnlySessionRejectsProductMutationBeforeGateway()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("一号", "One");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId,
            WorkspaceOpenMode.ReadOnly);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        var transport = new ControlledQueryTransport();
        await using var client = new JsonRpcClient(transport);
        using var gateway = new JsonRpcProductDataGateway(client);
        var sink = new FakeWebReplySink();
        var dispatcher = CreateDispatcher(sink, filter);
        dispatcher.SetProductDataGateway(gateway);
        using var payload = JsonDocument.Parse(
            """{"tableId":"tbl_records","operations":[]}""");

        dispatcher.Dispatch(new RoutedWebRequest(
            "mutation.apply",
            "read-only-write",
            payload.RootElement.Clone(),
            string.Empty,
            ScopeFor(opened, 1)));

        FakeWebReplySink.Reply? failed = await sink.WaitForFailedAsync();
        Assert.IsNotNull(failed);
        StringAssert.Contains(
            JsonSerializer.Serialize(failed.Payload),
            @"""code"":""WORKSPACE_READ_ONLY""");
        Assert.AreEqual(0, transport.WriteCount);
    }

    [TestMethod]
    public async Task ReadOnlySessionAdmitsPreviewImportTaskWithoutProtectionSnapshot()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("一号", "One");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId,
            WorkspaceOpenMode.ReadOnly);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        var transport = new ControlledQueryTransport();
        await using var client = new JsonRpcClient(transport);
        using var gateway = new JsonRpcProductDataGateway(client);
        var sink = new FakeWebReplySink();
        var dispatcher = CreateDispatcher(sink, filter);
        dispatcher.SetProductDataGateway(gateway);
        using var payload = JsonDocument.Parse(
            """{"kind":"data.previewImport","params":{"grantId":"grant-1","collection":"records","schemaRevision":"schema-1"}}""");

        dispatcher.Dispatch(new RoutedWebRequest(
            "task.create",
            "read-only-preview",
            payload.RootElement.Clone(),
            string.Empty,
            ScopeFor(opened, 1)));

        // The zero-write preview keeps the read-only admission the direct
        // data.previewImport endpoint always had and reaches the gateway…
        await transport.WaitForWriteAsync();
        Assert.AreEqual(1, transport.WriteCount);
        // …without an AlwaysSideEffectOnly protection snapshot.
        Assert.AreEqual(0, fixture.Protection.CallCount);
    }

    [TestMethod]
    public async Task ReadOnlySessionStillRejectsMutatingTaskKinds()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("二号", "Two");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId,
            WorkspaceOpenMode.ReadOnly);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        var transport = new ControlledQueryTransport();
        await using var client = new JsonRpcClient(transport);
        using var gateway = new JsonRpcProductDataGateway(client);
        var sink = new FakeWebReplySink();
        var dispatcher = CreateDispatcher(sink, filter);
        dispatcher.SetProductDataGateway(gateway);
        using var payload = JsonDocument.Parse(
            """{"kind":"data.applyImport","params":{"grantId":"grant-1","collection":"records","schemaRevision":"schema-1"}}""");

        dispatcher.Dispatch(new RoutedWebRequest(
            "task.create",
            "read-only-import",
            payload.RootElement.Clone(),
            string.Empty,
            ScopeFor(opened, 1)));

        FakeWebReplySink.Reply? failed = await sink.WaitForFailedAsync();
        Assert.IsNotNull(failed);
        StringAssert.Contains(
            JsonSerializer.Serialize(failed.Payload),
            @"""code"":""WORKSPACE_READ_ONLY""");
        Assert.AreEqual(0, transport.WriteCount);
    }

    [TestMethod]
    public async Task ReadOnlySessionRejectsForgedPreviewKindWithoutPreviewParams()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("三号", "Three");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId,
            WorkspaceOpenMode.ReadOnly);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        var transport = new ControlledQueryTransport();
        await using var client = new JsonRpcClient(transport);
        using var gateway = new JsonRpcProductDataGateway(client);
        var sink = new FakeWebReplySink();
        var dispatcher = CreateDispatcher(sink, filter);
        dispatcher.SetProductDataGateway(gateway);
        using var payload = JsonDocument.Parse(
            """{"kind":"data.previewImport","params":{"collection":"records"}}""");

        dispatcher.Dispatch(new RoutedWebRequest(
            "task.create",
            "forged-preview",
            payload.RootElement.Clone(),
            string.Empty,
            ScopeFor(opened, 1)));

        FakeWebReplySink.Reply? failed = await sink.WaitForFailedAsync();
        Assert.IsNotNull(failed);
        StringAssert.Contains(
            JsonSerializer.Serialize(failed.Payload),
            @"""code"":""WORKSPACE_READ_ONLY""");
        Assert.AreEqual(0, transport.WriteCount);
    }

    [TestMethod]
    public async Task ReadOnlySessionCancelsHostRegisteredPreviewTask()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("四号", "Four");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId,
            WorkspaceOpenMode.ReadOnly);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        var transport = new ControlledQueryTransport();
        await using var client = new JsonRpcClient(transport);
        using var gateway = new JsonRpcProductDataGateway(
            HostDataIoTaskGateway(client, filter, opened, "data.previewImport", out string taskId));
        var sink = new FakeWebReplySink();
        var controller = new ProductDataRequestController(sink, filter);
        controller.SetGateway(gateway);
        using var payload = JsonDocument.Parse(
            $"{{\"taskId\":\"{taskId}\"}}");

        Task dispatch = controller.DispatchAsync(new RoutedWebRequest(
            "task.cancel",
            "read-only-cancel",
            payload.RootElement.Clone(),
            string.Empty,
            ScopeFor(opened, 1)));

        // Cancelling the preview the Host itself registered as data.previewImport
        // reaches the worker lane instead of bouncing with WORKSPACE_READ_ONLY.
        await transport.WaitForWriteAsync();
        transport.CompleteResponse(JsonSerializer.SerializeToElement(true));
        await dispatch;
        Assert.AreEqual(1, transport.WriteCount);
        FakeWebReplySink.Reply? reply = await sink.WaitForAsync("task.cancel", 2000);
        Assert.IsNotNull(reply);
        Assert.AreEqual(taskId, JsonDocument.Parse(
            JsonSerializer.Serialize(reply.Payload)).RootElement
            .GetProperty("taskId").GetString());
    }

    [TestMethod]
    public async Task ReadOnlySessionStillRejectsCancellingWriteTasks()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("五号", "Five");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId,
            WorkspaceOpenMode.ReadOnly);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        var transport = new ControlledQueryTransport();
        await using var client = new JsonRpcClient(transport);
        using var gateway = new JsonRpcProductDataGateway(
            HostDataIoTaskGateway(client, filter, opened, "data.import", out string taskId));
        var sink = new FakeWebReplySink();
        var controller = new ProductDataRequestController(sink, filter);
        controller.SetGateway(gateway);
        using var payload = JsonDocument.Parse($$"""{"taskId":"{{taskId}}"}""");

        await controller.DispatchAsync(new RoutedWebRequest(
            "task.cancel",
            "read-only-cancel-import",
            payload.RootElement.Clone(),
            string.Empty,
            ScopeFor(opened, 1)));

        FakeWebReplySink.Reply? failed = await sink.WaitForFailedAsync();
        Assert.IsNotNull(failed);
        StringAssert.Contains(
            JsonSerializer.Serialize(failed.Payload),
            @"""code"":""WORKSPACE_READ_ONLY""");
        Assert.AreEqual(0, transport.WriteCount);
    }

    /// <summary>
    /// Builds the real invoker/gateway chain with one Host-admitted task so the
    /// admission decision reads the Host-registered kind, not test doubles.
    /// </summary>
    private static HostProductRpcInvoker HostDataIoTaskGateway(
        JsonRpcClient client,
        WorkspaceSessionEnvelopeFilter filter,
        WorkspaceSessionV2 opened,
        string kind,
        out string taskId)
    {
        var identity = new ProductSidecarIdentity(
            (opened.WorkspaceId ?? Guid.NewGuid()).ToString("D"),
            opened.SessionEpoch,
            1,
            Guid.NewGuid().ToString("D"));
        var taskOwner = new HostDataIoTaskRegistry();
        taskOwner.BindClient(client, identity);
        var invoker = new HostProductRpcInvoker(
            client,
            new ProductSidecarGenerationSnapshot(
                new object(),
                1,
                new PocketBaseAdminContext(
                    new Uri("http://127.0.0.1:8090"),
                    new Uri("http://127.0.0.1:8090"),
                    "x-session",
                    "secret"),
                identity,
                Array.Empty<ProductSidecarRegistration>()),
            filter,
            action => action(),
            taskOwner: taskOwner);
        (taskId, _) = taskOwner.Admit(client, identity, kind);
        return invoker;
    }

    [TestMethod]
    public async Task DangerousProductMutationProtectsBeforeGatewayWrite()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("一号", "One");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId,
            WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        var transport = new ControlledQueryTransport();
        await using var client = new JsonRpcClient(transport);
        using var gateway = new JsonRpcProductDataGateway(client);
        var sink = new FakeWebReplySink();
        var dispatcher = CreateDispatcher(sink, filter);
        dispatcher.SetProductDataGateway(gateway);
        using var payload = JsonDocument.Parse(
            """{"grantId":"grant-1","collection":"records","token":"import-1"}""");

        dispatcher.Dispatch(new RoutedWebRequest(
            "data.applyImport",
            "protected-import",
            payload.RootElement.Clone(),
            string.Empty,
            ScopeFor(opened, 1)));

        await transport.WaitForWriteAsync();
        Assert.AreEqual(1, fixture.Protection.CallCount);
    }

    [TestMethod]
    public async Task OrdinaryFieldPlanOwnsApplyAdmissionDespiteForgedConfirmation()
    {
        await using FieldProtectionHarness fixture =
            await FieldProtectionHarness.CreateAsync();

        await fixture.Controller.DispatchAsync(FieldRequest(
            "field.change.plan",
            "ordinary-plan",
            FieldPlanRequest("update", backupReceipt: "renderer-forged"),
            ScopeFor(fixture.Opened, 1)));
        await fixture.Controller.DispatchAsync(FieldRequest(
            "field.change.apply",
            "ordinary-apply",
            FieldApplyRequest(
                confirmations: ["backupReceipt"],
                protectionSnapshotId: "renderer-forged"),
            ScopeFor(fixture.Opened, 2)));

        Assert.AreEqual(0, fixture.Protection.CallCount);
        Assert.AreEqual(0, fixture.PythonWriteCount);
        Assert.AreEqual(
            string.Empty,
            fixture.ParametersFor("field.change.plan")
                .GetProperty("backupReceipt").GetString());
        Assert.IsFalse(
            fixture.ParametersFor("field.change.apply")
                .TryGetProperty("protectionSnapshotId", out _));
    }

    [TestMethod]
    public async Task PurgePlanAndApplyInjectHostOwnedProtectionReceipts()
    {
        await using FieldProtectionHarness fixture =
            await FieldProtectionHarness.CreateAsync();

        await fixture.Controller.DispatchAsync(FieldRequest(
            "field.change.plan",
            "purge-plan",
            FieldPlanRequest("purge", backupReceipt: "renderer-forged"),
            ScopeFor(fixture.Opened, 1)));
        Assert.AreEqual(1, fixture.Protection.CallCount);
        Assert.AreEqual(
            fixture.Protection.LastReceipt!.SnapshotId.ToString("D"),
            fixture.ParametersFor("field.change.plan")
                .GetProperty("backupReceipt").GetString());

        await fixture.Controller.DispatchAsync(FieldRequest(
            "field.change.apply",
            "purge-apply",
            FieldApplyRequest(
                confirmations: ["backupReceipt", "fieldName"],
                protectionSnapshotId: "renderer-forged"),
            ScopeFor(fixture.Opened, 2)));

        Assert.AreEqual(2, fixture.Protection.CallCount);
        Assert.AreEqual(
            fixture.Protection.LastReceipt!.SnapshotId.ToString("D"),
            fixture.ParametersFor("field.change.apply")
                .GetProperty("protectionSnapshotId").GetString());
        Assert.AreEqual(0, fixture.PythonWriteCount);
    }

    [TestMethod]
    public async Task UnknownFieldPlanApplyFailsClosedWithProtection()
    {
        await using FieldProtectionHarness fixture =
            await FieldProtectionHarness.CreateAsync();

        await fixture.Controller.DispatchAsync(FieldRequest(
            "field.change.apply",
            "unknown-apply",
            FieldApplyRequest(confirmations: []),
            ScopeFor(fixture.Opened, 1)));

        Assert.AreEqual(1, fixture.Protection.CallCount);
        Assert.AreEqual(
            fixture.Protection.LastReceipt!.SnapshotId.ToString("D"),
            fixture.ParametersFor("field.change.apply")
                .GetProperty("protectionSnapshotId").GetString());
        Assert.AreEqual(0, fixture.PythonWriteCount);
    }

    [TestMethod]
    [DataRow("snapshot.file_state_too_large")]
    [DataRow("workspace.protection_response_invalid")]
    [DataRow("workspace.protection_not_writable")]
    [DataRow(null)]
    public async Task DocumentMatchDistinguishesSnapshotRejectionFromLostDispatchReply(
        string? protectionError)
    {
        await using FieldProtectionHarness fixture =
            await FieldProtectionHarness.CreateAsync(
                protectionFailure: protectionError is null ? null
                    : new WorkspaceRegistryException(protectionError, "Snapshot rejected."));
        var forwarder = new ControlledProductSidecarForwarder((_, _) =>
            Task.FromException<ProductSidecarForwardResult>(
                new TimeoutException("dispatch timed out")));
        fixture.Controller.SetProductSidecarForwarder(forwarder);
        JsonElement payload = JsonSerializer.SerializeToElement(new
        {
            preview = new
            {
                recordScope = new { tableId = "contracts", keyword = "", filters = Array.Empty<object>() },
                fieldId = "number",
                recordVersion = "records-1",
            },
            fileVersion = "files-1",
            role = "source",
            versionMode = "pinned",
            items = new[] { new { recordId = "row", documentId = "doc", revisionId = "rev" } },
            idempotencyKey = "matching",
        });

        await fixture.Controller.DispatchAsync(FieldRequest(
            "recordDocumentLink.applyMatches",
            "match-request",
            payload,
            ScopeFor(fixture.Opened, 1)));

        Assert.AreEqual(1, fixture.Protection.CallCount);
        Assert.AreEqual(protectionError is null ? 1 : 0, forwarder.CallCount);
        Assert.AreEqual(0, fixture.PythonWriteCount);
        FakeWebReplySink.Reply? failure = await fixture.Sink.WaitForFailedAsync();
        Assert.IsNotNull(failure);
        Assert.AreEqual("match-request", failure.RequestId);
        Assert.AreEqual(
            protectionError is null ? "PRODUCT_DATA_FAILED" : "MATCH_PROTECTION_FAILED",
            JsonSerializer.SerializeToElement(failure.Payload).GetProperty("code").GetString());
    }

    [TestMethod]
    public async Task ProtectionFailureTracesProtectionStageWithoutEnteringGateway()
    {
        var traces = new List<string>();
        await using FieldProtectionHarness fixture =
            await FieldProtectionHarness.CreateAsync(
                protectionFailure: new TimeoutException("protection snapshot timed out"),
                traceError: traces.Add);

        await fixture.Controller.DispatchAsync(FieldRequest(
            "field.change.apply",
            "rlzhp8xk-7-3f2a8d1e-0c4b-4f8a-9d2e-1a2b3c4d5e6f",
            FieldApplyRequest(confirmations: []),
            ScopeFor(fixture.Opened, 1)));

        Assert.AreEqual(1, fixture.Protection.CallCount);
        Assert.AreEqual(0, fixture.Forwarder.CallCount, "The sidecar gateway must not be entered.");
        Assert.AreEqual(0, fixture.PythonWriteCount, "The Python gateway must not be entered.");
        FakeWebReplySink.Reply? failure = await fixture.Sink.WaitForFailedAsync();
        Assert.IsNotNull(failure);
        Assert.AreEqual(
            "rlzhp8xk-7-3f2a8d1e-0c4b-4f8a-9d2e-1a2b3c4d5e6f",
            failure.RequestId);
        AssertStagedFailureTrace(
            traces,
            "field.change.apply",
            "protection");
        Assert.AreEqual(
            "PRODUCT_DATA_FAILED",
            JsonSerializer.SerializeToElement(failure.Payload).GetProperty("code").GetString());
        Assert.AreEqual(
            "Product data operation failed.",
            JsonSerializer.SerializeToElement(failure.Payload).GetProperty("message").GetString());
    }

    [TestMethod]
    public async Task DispatchFailureTracesDispatchStageAndKeepsRendererReply()
    {
        var traces = new List<string>();
        await using FieldProtectionHarness fixture =
            await FieldProtectionHarness.CreateAsync(traceError: traces.Add);
        var throwingForwarder = new ControlledProductSidecarForwarder((_, _) =>
            Task.FromException<ProductSidecarForwardResult>(
                new TimeoutException("dispatch timed out")));
        fixture.Controller.SetProductSidecarForwarder(throwingForwarder);

        await fixture.Controller.DispatchAsync(FieldRequest(
            "field.change.apply",
            "rlzhp8xk-8-9d8c7b6a-5e4f-4032-b1a0-9f8e7d6c5b4a",
            FieldApplyRequest(confirmations: []),
            ScopeFor(fixture.Opened, 1)));

        Assert.AreEqual(1, fixture.Protection.CallCount, "Protection must have completed first.");
        Assert.AreEqual(1, throwingForwarder.CallCount);
        Assert.AreEqual(0, fixture.Forwarder.CallCount);
        FakeWebReplySink.Reply? failure = await fixture.Sink.WaitForFailedAsync();
        Assert.IsNotNull(failure);
        Assert.AreEqual(
            "rlzhp8xk-8-9d8c7b6a-5e4f-4032-b1a0-9f8e7d6c5b4a",
            failure.RequestId);
        AssertStagedFailureTrace(
            traces,
            "field.change.apply",
            "dispatch");
        Assert.AreEqual(
            "PRODUCT_DATA_FAILED",
            JsonSerializer.SerializeToElement(failure.Payload).GetProperty("code").GetString());
        Assert.AreEqual(
            "Product data operation failed.",
            JsonSerializer.SerializeToElement(failure.Payload).GetProperty("message").GetString());
    }

    [TestMethod]
    public async Task GatewayReplacementDoesNotReuseOrdinaryFieldPlanAdmission()
    {
        await using FieldProtectionHarness fixture =
            await FieldProtectionHarness.CreateAsync();
        await fixture.Controller.DispatchAsync(FieldRequest(
            "field.change.plan",
            "gateway-plan",
            FieldPlanRequest("update"),
            ScopeFor(fixture.Opened, 1)));

        var replacementTransport = new ControlledQueryTransport();
        await using var replacementClient = new JsonRpcClient(replacementTransport);
        using var replacementGateway = new JsonRpcProductDataGateway(replacementClient);
        var replacementForwarder = new ControlledProductSidecarForwarder((call, _) =>
            Task.FromResult<ProductSidecarForwardResult>(new ProductSidecarSuccess(
                call.Wire.Clone(),
                FieldChangeOwnerResponses.Apply(call.Parameters))));
        fixture.Controller.SetGateway(replacementGateway);
        fixture.Controller.SetProductSidecarForwarder(replacementForwarder);
        await fixture.Controller.DispatchAsync(FieldRequest(
            "field.change.apply",
            "gateway-apply",
            FieldApplyRequest(confirmations: []),
            ScopeFor(fixture.Opened, 2)));

        Assert.AreEqual(1, fixture.Protection.CallCount);
        Assert.IsTrue(replacementForwarder.Calls
            .Single(call => call.Method == "field.change.apply")
            .Parameters.TryGetProperty("protectionSnapshotId", out _));
        Assert.AreEqual(0, fixture.PythonWriteCount);
        Assert.AreEqual(0, replacementTransport.WriteCount);
    }

    [TestMethod]
    public async Task LatePlanResponseCannotRepopulateLedgerAfterGatewayReplacement()
    {
        await using FieldProtectionHarness fixture =
            await FieldProtectionHarness.CreateAsync(holdPlanResponse: true);

        Task latePlan = fixture.Controller.DispatchAsync(FieldRequest(
            "field.change.plan",
            "late-gateway-plan",
            FieldPlanRequest("update"),
            ScopeFor(fixture.Opened, 1)));
        try
        {
            await fixture.PlanForwarded.WaitAsync(TimeSpan.FromSeconds(2));

            var replacementTransport = new ControlledQueryTransport();
            await using var replacementClient = new JsonRpcClient(replacementTransport);
            using var replacementGateway = new JsonRpcProductDataGateway(replacementClient);
            var replacementForwarder = new ControlledProductSidecarForwarder((call, _) =>
                Task.FromResult<ProductSidecarForwardResult>(new ProductSidecarSuccess(
                    call.Wire.Clone(),
                    FieldChangeOwnerResponses.Apply(call.Parameters))));
            fixture.Controller.SetGateway(replacementGateway);
            fixture.Controller.SetProductSidecarForwarder(replacementForwarder);
            fixture.ReleasePlan();
            // As in SwitchDrainsInflightRequestBeforeProtectionSnapshot, QA bounds completion.
            await latePlan;
            await fixture.Controller.DispatchAsync(FieldRequest(
                "field.change.apply",
                "late-gateway-apply",
                FieldApplyRequest(confirmations: []),
                ScopeFor(fixture.Opened, 2)));

            Assert.AreEqual(1, fixture.Protection.CallCount);
            Assert.IsTrue(replacementForwarder.Calls
                .Single(call => call.Method == "field.change.apply")
                .Parameters.TryGetProperty("protectionSnapshotId", out _));
            Assert.AreEqual(0, fixture.PythonWriteCount);
            Assert.AreEqual(0, replacementTransport.WriteCount);
        }
        finally
        {
            fixture.ReleasePlan();
            // As in SwitchDrainsInflightRequestBeforeProtectionSnapshot, QA bounds completion.
            await latePlan;
        }
    }

    [TestMethod]
    public async Task WorkspaceEpochDoesNotReuseOrdinaryFieldPlanAdmission()
    {
        await using FieldProtectionHarness fixture =
            await FieldProtectionHarness.CreateAsync();
        WorkspaceRegistryEntryV2 second = fixture.AddWorkspace("Other", "Other");
        await fixture.Controller.DispatchAsync(FieldRequest(
            "field.change.plan",
            "workspace-plan",
            FieldPlanRequest("update"),
            ScopeFor(fixture.Opened, 1)));

        WorkspaceSessionV2 switched = await fixture.Manager.SwitchAsync(
            second.WorkspaceId,
            WorkspaceOpenMode.Writable);
        int protectionCallsAfterSwitch = fixture.Protection.CallCount;
        await fixture.Controller.DispatchAsync(FieldRequest(
            "field.change.apply",
            "workspace-apply",
            FieldApplyRequest(confirmations: []),
            ScopeFor(switched, 1)));

        Assert.AreEqual(
            protectionCallsAfterSwitch + 1,
            fixture.Protection.CallCount);
    }

    [TestMethod]
    public async Task LatePlanResponseCannotAuthorizeApplyAfterWorkspaceEpochSwitch()
    {
        await using FieldProtectionHarness fixture =
            await FieldProtectionHarness.CreateAsync(holdPlanResponse: true);
        WorkspaceRegistryEntryV2 second = fixture.AddWorkspace("Other", "Other");

        Task latePlan = fixture.Controller.DispatchAsync(FieldRequest(
            "field.change.plan",
            "late-workspace-plan",
            FieldPlanRequest("update"),
            ScopeFor(fixture.Opened, 1)));
        try
        {
            await fixture.PlanForwarded.WaitAsync(TimeSpan.FromSeconds(2));
            WorkspaceSessionV2 switched = await fixture.Manager.SwitchAsync(
                second.WorkspaceId,
                WorkspaceOpenMode.Writable);
            int protectionCallsAfterSwitch = fixture.Protection.CallCount;

            fixture.ReleasePlan();
            // As in SwitchDrainsInflightRequestBeforeProtectionSnapshot, QA bounds completion.
            await latePlan;
            await fixture.Controller.DispatchAsync(FieldRequest(
                "field.change.apply",
                "late-workspace-apply",
                FieldApplyRequest(confirmations: []),
                ScopeFor(switched, 1)));

            Assert.AreEqual(
                protectionCallsAfterSwitch + 1,
                fixture.Protection.CallCount);
            Assert.IsTrue(fixture.ParametersFor("field.change.apply")
                .TryGetProperty("protectionSnapshotId", out _));
        }
        finally
        {
            fixture.ReleasePlan();
            // As in SwitchDrainsInflightRequestBeforeProtectionSnapshot, QA bounds completion.
            await latePlan;
        }
    }

    [TestMethod]
    [DataRow("invalid-action")]
    [DataRow("invalid-actor")]
    [DataRow("invalid-confirmations")]
    [DataRow("wrong-case-action")]
    [DataRow("duplicate-action")]
    [DataRow("duplicate-plan-id")]
    [DataRow("duplicate-backup-receipt")]
    public async Task MalformedFieldPayloadIsRejectedBeforeProtectionAndGateway(
        string malformedCase)
    {
        await using FieldProtectionHarness fixture =
            await FieldProtectionHarness.CreateAsync();
        (string requestType, JsonElement payload) = MalformedFieldPayload(malformedCase);

        await fixture.Controller.DispatchAsync(new RoutedWebRequest(
            requestType,
            "malformed-field-request",
            payload,
            string.Empty,
            ScopeFor(fixture.Opened, 1)));

        Assert.AreEqual(0, fixture.Protection.CallCount);
        Assert.AreEqual(0, fixture.PythonWriteCount);
        Assert.AreEqual(0, fixture.Forwarder.CallCount);
        FakeWebReplySink.Reply? failure = await fixture.Sink.WaitForFailedAsync();
        Assert.IsNotNull(failure);
        StringAssert.Contains(
            JsonSerializer.Serialize(failure.Payload),
            @"""code"":""BAD_PAYLOAD""");
    }

    /// <summary>Asserts the closed 11-field staged failure schema with no content leakage.</summary>
    private static void AssertStagedFailureTrace(
        List<string> traces,
        string operation,
        string stage)
    {
        string line = traces.Single();
        using JsonDocument document = JsonDocument.Parse(line);
        JsonElement root = document.RootElement;
        Assert.AreEqual(11, root.EnumerateObject().Count());
        Assert.AreEqual("error", root.GetProperty("level").GetString());
        Assert.AreEqual(
            "VibeTable.Desktop.ProductDataRequestController",
            root.GetProperty("module").GetString());
        Assert.AreEqual($"{operation}.{stage}", root.GetProperty("event").GetString());
        Assert.AreEqual(
            "PRODUCT_RPC_FAILED:TimeoutException",
            root.GetProperty("errorCode").GetString());
        // No renderer-controlled identifier is trusted into persisted diagnostics.
        Assert.AreEqual(
            JsonValueKind.Null,
            root.GetProperty("requestId").ValueKind);
        Assert.AreEqual(JsonValueKind.Number, root.GetProperty("durationMs").ValueKind);
        Assert.IsTrue(root.GetProperty("durationMs").GetDouble() >= 0);
        foreach (string closedField in new[]
                 {
                     "operationId", "workspaceId", "sessionEpoch", "jobId",
                 })
            Assert.AreEqual(JsonValueKind.Null, root.GetProperty(closedField).ValueKind);
    }

    private static void AssertRetiredReply(FakeWebReplySink sink, string requestId)
    {
        FakeWebReplySink.Reply reply = sink.Replies.Single(item => item.RequestId == requestId);
        Assert.AreEqual("operation.failed", reply.Type);
        JsonElement payload = JsonSerializer.SerializeToElement(reply.Payload);
        Assert.AreEqual("workspace.session_stale", payload.GetProperty("code").GetString());
        Assert.IsFalse(sink.Replies.Any(item => item.RequestId is null));
    }

    [TestMethod]
    [DataRow(null, true)]
    [DataRow("selection-retired", true)]
    [DataRow("selection-active", false)]
    public async Task TableSelectionRetirementDoesNotEscapeAsWorkspaceError(string? requestId, bool retire)
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("一号", "One");
        WorkspaceRegistryEntryV2 second = fixture.AddWorkspace("二号", "Two");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId, WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        fixture.Manager.SetRequestDrainHook(filter);
        var gateway = new FakeTableRpcGateway();
        gateway.DatabaseOpenResults["db"] = new DatabaseOpenResult(
            new[] { "records" }, Array.Empty<string>(), TestDisplayNames.For("records"));
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var read = new TaskCompletionSource<TableSelectionProjection>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        gateway.SelectionOpenOverride = async (_, _, _) =>
        {
            Assert.IsTrue(filter.TryCaptureHost(
                opened.WorkspaceId!.Value, opened.SessionEpoch, Guid.NewGuid(), out var lease));
            using (lease)
            {
                started.TrySetResult();
                return await read.Task.WaitAsync(lease!.CancellationToken);
            }
        };
        var workspace = new TableWorkspaceService(gateway);
        await workspace.OpenDatabaseAsync("db");
        var notifications = new List<TableNotification>();
        workspace.Notification += notifications.Add;
        var sink = new FakeWebReplySink();
        using var dispatcher = new WorkspaceRequestDispatcher(
            workspace, new FakeDatabasePicker("local://configured"), sink,
            NoDatabaseOpenRoute.Instance, sessionEnvelopeFilter: filter);
        using var document = JsonDocument.Parse("""{"table":"records"}""");
        Task dispatch = dispatcher.DispatchAsyncForTesting(new RoutedWebRequest(
            "table.selected", requestId, document.RootElement.Clone(), string.Empty, ScopeFor(opened, 1)));
        await started.Task.WaitAsync(TimeSpan.FromSeconds(2));
        try
        {
            if (!retire)
            {
                read.TrySetCanceled();
                await Assert.ThrowsExactlyAsync<TaskCanceledException>(() => dispatch);
                Assert.AreEqual(WorkspaceSessionState.OpenedWritable, fixture.Manager.Current.State);
                return;
            }
            Task switching = fixture.Manager.SwitchAsync(second.WorkspaceId, WorkspaceOpenMode.Writable);
            await dispatch.WaitAsync(TimeSpan.FromSeconds(2));
            await switching.WaitAsync(TimeSpan.FromSeconds(2));
            Assert.AreEqual(0, notifications.Count);
            Assert.AreEqual(0, sink.Replies.Count);
        }
        finally
        {
            read.TrySetCanceled();
        }
    }
    [TestMethod]
    public async Task TableSelectionRejectsRetiredScopeBeforeResolvingTable()
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("一号", "One");
        WorkspaceRegistryEntryV2 second = fixture.AddWorkspace("二号", "Two");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId, WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        await fixture.Manager.SwitchAsync(second.WorkspaceId, WorkspaceOpenMode.Writable);
        var sink = new FakeWebReplySink();
        using var dispatcher = CreateDispatcher(sink, filter);
        using var document = JsonDocument.Parse("""{"table":"not-in-current-workspace"}""");
        await dispatcher.DispatchAsyncForTesting(new RoutedWebRequest(
            "table.selected", "selection-stale", document.RootElement.Clone(),
            string.Empty, ScopeFor(opened, 1)));
        FakeWebReplySink.Reply reply = sink.Replies.Single();
        Assert.AreEqual("selection-stale", reply.RequestId);
        Assert.AreEqual("operation.failed", reply.Type);
        JsonElement payload = JsonSerializer.SerializeToElement(reply.Payload);
        Assert.AreEqual("BAD_WORKSPACE_SCOPE", payload.GetProperty("code").GetString());
    }
    [TestMethod]
    [DataRow("field.change.status", "{\"jobId\":\"job-retired\"}")]
    [DataRow("field.recycleBin.list", "{\"tableId\":\"tbl_records\"}")]
    [DataRow("formula.draft.validate", "{\"tableId\":\"tbl_records\",\"displaySource\":\"1 + 1\"}")]
    public async Task GoFieldReadSettlesBeforeRetiredRuntimeDrains(
        string type, string payload)
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("一号", "One");
        WorkspaceRegistryEntryV2 second = fixture.AddWorkspace("二号", "Two");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId, WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        fixture.Manager.SetRequestDrainHook(filter);
        var transport = new ControlledQueryTransport();
        await using var client = new JsonRpcClient(transport);
        using var gateway = new JsonRpcProductDataGateway(client);
        var sink = new FakeWebReplySink();
        var controller = new ProductDataRequestController(sink, sessionEnvelopeFilter: filter);
        controller.SetGateway(gateway);
        var started = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var response = new TaskCompletionSource<ProductSidecarForwardResult>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        ProductSidecarForwardCall? forwarded = null;
        var sidecar = new ControlledProductSidecarForwarder((call, token) =>
        {
            forwarded = call;
            started.TrySetResult();
            return response.Task.WaitAsync(token);
        });
        controller.SetProductSidecarForwarder(sidecar);
        using var document = JsonDocument.Parse(payload);
        Task dispatch = controller.DispatchAsync(FieldRequest(
            type, "relation-retired", document.RootElement.Clone(), ScopeFor(opened, 1)));
        await started.Task.WaitAsync(TimeSpan.FromSeconds(2));

        Task<WorkspaceSessionV2> switching = fixture.Manager.SwitchAsync(
            second.WorkspaceId, WorkspaceOpenMode.Writable);
        try
        {
            await dispatch.WaitAsync(TimeSpan.FromSeconds(2));
            await switching.WaitAsync(TimeSpan.FromSeconds(2));
        }
        finally
        {
            response.TrySetResult(new ProductSidecarSuccess(
                forwarded!.Wire.Clone(),
                type == "field.recycleBin.list"
                    ? JsonSerializer.SerializeToElement(new
                    {
                        contract = "vibetable.schema.v2", fields = Array.Empty<object>(),
                    })
                    : type == "formula.draft.validate"
                        ? JsonSerializer.SerializeToElement(new
                        {
                            canonicalSource = "1 + 1", resultType = "number",
                            dependencies = Array.Empty<string>(),
                            relationAggregatePaths = Array.Empty<string>(),
                        })
                        : JsonSerializer.SerializeToElement(new { status = "running" })));
        }

        FakeWebReplySink.Reply reply = sink.Replies.Single();
        Assert.AreEqual("relation-retired", reply.RequestId);
        Assert.AreEqual("operation.failed", reply.Type);
        JsonElement result = JsonSerializer.SerializeToElement(reply.Payload);
        Assert.AreEqual("workspace.session_stale", result.GetProperty("code").GetString());
        Assert.AreEqual(1, sidecar.CallCount);
        Assert.AreEqual(0, transport.WriteCount);
    }

    [TestMethod]
    [DataRow("lookup.valuePage",
        "{\"collection\":\"records\",\"fieldRef\":\"owner.name\",\"sourceRecordId\":\"record-1\","
        + "\"schemaRevision\":\"s1\",\"permissionRevision\":\"p1\",\"lookupRevision\":\"l1\","
        + "\"offset\":0,\"limit\":10}")]
    [DataRow("relation.previewDelta", "{\"relationId\":\"records.owner\",\"sourceItemId\":\"record-1\",\"expectedSchemaRevision\":\"schema-1\",\"adds\":[],\"removes\":[],\"idempotencyKey\":\"preview-test\"}")]
    [DataRow("field.settings.describe", "{\"tableId\":\"tbl_records\",\"fieldId\":\"fld_title\"}")]
    [DataRow("lookup.query", ProductDataSidecarRoutingTests.LookupQueryPayload)]
    [DataRow("query.validateSnapshot", ProductDataSidecarRoutingTests.SnapshotPayload)]
    public async Task RelationReadRejectsRetiredScopeBeforeGateway(string type, string payload)
    {
        using var fixture = new SessionFixture();
        WorkspaceRegistryEntryV2 first = fixture.AddWorkspace("一号", "One");
        WorkspaceRegistryEntryV2 second = fixture.AddWorkspace("二号", "Two");
        WorkspaceSessionV2 opened = await fixture.Manager.OpenAsync(
            first.WorkspaceId, WorkspaceOpenMode.Writable);
        using var filter = new WorkspaceSessionEnvelopeFilter(fixture.Manager);
        await fixture.Manager.SwitchAsync(second.WorkspaceId, WorkspaceOpenMode.Writable);
        var transport = new ControlledQueryTransport();
        await using var client = new JsonRpcClient(transport);
        using var gateway = new JsonRpcProductDataGateway(client);
        var sink = new FakeWebReplySink();
        var controller = new ProductDataRequestController(sink, sessionEnvelopeFilter: filter);
        controller.SetGateway(gateway);
        var sidecar = new ControlledProductSidecarForwarder((call, _) =>
            Task.FromResult<ProductSidecarForwardResult>(new ProductSidecarSuccess(
                call.Wire.Clone(), JsonSerializer.SerializeToElement(new { rows = Array.Empty<object>() }))));
        controller.SetProductSidecarForwarder(sidecar);
        using var document = JsonDocument.Parse(payload);
        Task dispatch = controller.DispatchAsync(new RoutedWebRequest(
            type, "relation-stale", document.RootElement.Clone(), string.Empty, ScopeFor(opened, 1)));
        try
        {
            await dispatch.WaitAsync(TimeSpan.FromSeconds(2));
        }
        finally
        {
            transport.CompleteResponse();
        }

        Assert.AreEqual(0, transport.WriteCount);
        Assert.AreEqual(0, sidecar.CallCount);
        FakeWebReplySink.Reply reply = sink.Replies.Single();
        Assert.AreEqual("relation-stale", reply.RequestId);
        Assert.AreEqual("operation.failed", reply.Type);
        JsonElement result = JsonSerializer.SerializeToElement(reply.Payload);
        Assert.AreEqual("BAD_WORKSPACE_SCOPE", result.GetProperty("code").GetString());
    }

    private static WorkspaceRequestDispatcher CreateDispatcher(
        FakeWebReplySink sink,
        WorkspaceSessionEnvelopeFilter filter)
        => new(
            new TableWorkspaceService(new FakeTableRpcGateway()),
            new FakeDatabasePicker("local://configured"),
            sink,
            NoDatabaseOpenRoute.Instance,
            readRecoveryTimeout: TimeSpan.FromMilliseconds(750),
            sessionEnvelopeFilter: filter);

    private static JsonElement FieldPlanRequest(
        string action,
        string backupReceipt = "")
        => JsonSerializer.SerializeToElement(new
        {
            action,
            tableId = "tbl_records",
            fieldId = "fld_title",
            expectedSchemaRevision = "schema_1",
            expectedDataRevision = (long?)null,
            draft = (object?)null,
            actor = new { id = "tester", kind = "user" },
            conversionRule = "",
            confirmation = action == "purge" ? "Title" : "",
            backupReceipt,
        });

    private static JsonElement FieldApplyRequest(
        string[] confirmations,
        string? protectionSnapshotId = null)
    {
        var payload = new JsonObject
        {
            ["planId"] = FieldChangeOwnerResponses.PlanId,
            ["planHash"] = FieldChangeOwnerResponses.PlanHash,
            ["operationId"] = "operation-1",
            ["actor"] = new JsonObject
            {
                ["id"] = "tester",
                ["kind"] = "user",
            },
            ["confirmations"] = new JsonArray(
                confirmations.Select(value => JsonValue.Create(value)).ToArray()),
        };
        if (protectionSnapshotId is not null)
            payload["protectionSnapshotId"] = protectionSnapshotId;
        return JsonSerializer.SerializeToElement(payload);
    }

    private static (string Type, JsonElement Payload) MalformedFieldPayload(
        string malformedCase)
    {
        if (malformedCase == "invalid-confirmations")
        {
            JsonObject apply = JsonNode.Parse(
                FieldApplyRequest(confirmations: []).GetRawText())!
                .AsObject();
            apply["confirmations"] = new JsonArray(new JsonObject());
            return (
                "field.change.apply",
                JsonSerializer.SerializeToElement(apply));
        }
        if (malformedCase == "duplicate-plan-id")
        {
            string apply = FieldApplyRequest(confirmations: []).GetRawText()
                .Replace(
                    $"\"planId\":\"{FieldChangeOwnerResponses.PlanId}\"",
                    $"\"planId\":\"forged\",\"planId\":\"{FieldChangeOwnerResponses.PlanId}\"",
                    StringComparison.Ordinal);
            return ("field.change.apply", ParseClone(apply));
        }
        string planRaw = FieldPlanRequest("purge").GetRawText();
        if (malformedCase == "duplicate-action")
        {
            return (
                "field.change.plan",
                ParseClone(planRaw.Replace(
                    "\"action\":\"purge\"",
                    "\"action\":\"update\",\"action\":\"purge\"",
                    StringComparison.Ordinal)));
        }
        if (malformedCase == "duplicate-backup-receipt")
        {
            return (
                "field.change.plan",
                ParseClone(planRaw.Replace(
                    "\"backupReceipt\":\"\"",
                    "\"backupReceipt\":\"forged\",\"backupReceipt\":\"\"",
                    StringComparison.Ordinal)));
        }
        JsonObject plan = JsonNode.Parse(
            planRaw)!.AsObject();
        if (malformedCase == "invalid-action")
            plan["action"] = "destroy";
        else if (malformedCase == "invalid-actor")
            plan["actor"] = new JsonObject { ["id"] = "tester" };
        else if (malformedCase == "wrong-case-action")
        {
            plan.Remove("action");
            plan["Action"] = "purge";
        }
        else
            throw new ArgumentOutOfRangeException(nameof(malformedCase));
        return (
            "field.change.plan",
            JsonSerializer.SerializeToElement(plan));
    }

    private static JsonElement ParseClone(string json)
    {
        using JsonDocument document = JsonDocument.Parse(json);
        return document.RootElement.Clone();
    }

    private static async Task WaitUntilAsync(Func<bool> condition)
    {
        using var timeout = new CancellationTokenSource(
            TimeSpan.FromSeconds(2));
        while (!condition())
            await Task.Delay(10, timeout.Token);
    }

    private static RoutedWebRequest QueryPageRequest(
        string requestId,
        WorkspaceWireScope scope)
    {
        using var document = JsonDocument.Parse(
            """{"tableId":"tbl_records","query":{"filters":[],"sorts":[],"offset":0,"limit":100}}""");
        return new RoutedWebRequest(
            "query.page",
            requestId,
            document.RootElement.Clone(),
            string.Empty,
            scope);
    }

    private static RoutedWebRequest GoReadRequest(
        string method, string requestId, WorkspaceWireScope scope)
    {
        RoutedWebRequest request = GoQueryRequest(requestId, scope);
        if (method == "field.settings.describe")
            return request with
            {
                Type = method,
                Payload = ProductDataSidecarRoutingTests.FieldSettingsParameters(),
            };
        return method == "query.validateSnapshot"
            ? request with
            {
                Type = method,
                Payload = JsonSerializer.Deserialize<JsonElement>(ProductDataSidecarRoutingTests.SnapshotPayload),
            }
            : method == "lookup.query"
            ? request with
            {
                Type = method,
                Payload = JsonSerializer.Deserialize<JsonElement>(ProductDataSidecarRoutingTests.LookupQueryPayload),
            }
            : method == "lookup.valuePage"
            ? request with
            {
                Type = method,
                Payload = JsonSerializer.SerializeToElement(new { collection = "records", fieldRef = "owner.name", sourceRecordId = "record-1", schemaRevision = "s1", permissionRevision = "p1", lookupRevision = "l1", offset = 0, limit = 10 }),
            }
            : method == "relation.searchTargets"
            ? request with
            {
                Type = method,
                Payload = JsonSerializer.SerializeToElement(new { relationId = "records.owner" }),
            }
            : method == "relation.previewDelta"
            ? request with
            {
                Type = method,
                Payload = JsonSerializer.SerializeToElement(new { relationId = "records.owner", sourceItemId = "record-1",
                    expectedSchemaRevision = "schema-1", adds = Array.Empty<object>(),
                    removes = Array.Empty<object>(), idempotencyKey = "preview-test" }),
            }
            : request;
    }

    private static RoutedWebRequest GoQueryRequest(
        string requestId,
        WorkspaceWireScope scope)
    {
        RoutedWebRequest request = QueryPageRequest(requestId, scope);
        JsonElement wire = JsonSerializer.SerializeToElement(new
        {
            scope = scope.Scope,
            workspaceId = scope.WorkspaceId,
            sessionEpoch = scope.SessionEpoch,
            operationId = scope.OperationId,
            sequence = scope.Sequence,
        });
        return request with { Wire = wire };
    }

    private static ProductRpcRouteSelector GoQuerySelector()
        => new(ProductRpcCapabilityManifest.Default);

    private static JsonElement WireFor(WorkspaceWireScope scope)
        => JsonSerializer.SerializeToElement(new
        {
            scope = scope.Scope,
            workspaceId = scope.WorkspaceId,
            sessionEpoch = scope.SessionEpoch,
            operationId = scope.OperationId,
            sequence = scope.Sequence,
        });

    private static RoutedWebRequest FieldRequest(
        string type,
        string requestId,
        JsonElement payload,
        WorkspaceWireScope scope)
        => new(
            type,
            requestId,
            payload,
            string.Empty,
            scope,
            WireFor(scope));

    private static WorkspaceWireScope ScopeFor(
        WorkspaceSessionV2 session,
        ulong sequence)
        => new()
        {
            Scope = "workspace",
            WorkspaceId = session.WorkspaceId!.Value,
            SessionEpoch = session.SessionEpoch,
            OperationId = Guid.NewGuid(),
            Sequence = sequence,
        };

    private sealed class FieldProtectionHarness : IAsyncDisposable
    {
        private readonly SessionFixture _session;
        private readonly WorkspaceSessionEnvelopeFilter _filter;
        private readonly ControlledQueryTransport _python;
        private readonly JsonRpcClient _client;
        private readonly JsonRpcProductDataGateway _gateway;
        private readonly ControlledProductSidecarForwarder _forwarder;
        private readonly TaskCompletionSource<bool> _planForwarded;
        private readonly TaskCompletionSource<bool> _releasePlan;

        private FieldProtectionHarness(
            SessionFixture session,
            WorkspaceSessionV2 opened,
            WorkspaceSessionEnvelopeFilter filter,
            ControlledQueryTransport python,
            JsonRpcClient client,
            JsonRpcProductDataGateway gateway,
            ControlledProductSidecarForwarder forwarder,
            TaskCompletionSource<bool> planForwarded,
            TaskCompletionSource<bool> releasePlan,
            FakeWebReplySink sink,
            ProductDataRequestController controller)
        {
            _session = session;
            Opened = opened;
            _filter = filter;
            _python = python;
            _client = client;
            _gateway = gateway;
            _forwarder = forwarder;
            _planForwarded = planForwarded;
            _releasePlan = releasePlan;
            Sink = sink;
            Controller = controller;
        }

        public WorkspaceSessionV2 Opened { get; }
        public ControlledProductSidecarForwarder Forwarder => _forwarder;
        public FakeWebReplySink Sink { get; }
        public ProductDataRequestController Controller { get; }
        public BlockingProtectionHook Protection => _session.Protection;
        public WorkspaceSessionManager Manager => _session.Manager;
        public int PythonWriteCount => _python.WriteCount;
        public Task PlanForwarded => _planForwarded.Task;

        public void ReleasePlan() => _releasePlan.TrySetResult(true);

        public JsonElement ParametersFor(string method)
            => _forwarder.Calls.Last(call => call.Method == method).Parameters;

        public static async Task<FieldProtectionHarness> CreateAsync(
            bool holdPlanResponse = false,
            Exception? protectionFailure = null,
            Action<string>? traceError = null)
        {
            var session = new SessionFixture(protectionFailure: protectionFailure);
            WorkspaceRegistryEntryV2 first = session.AddWorkspace("Fields", "Fields");
            WorkspaceSessionV2 opened = await session.Manager.OpenAsync(
                first.WorkspaceId,
                WorkspaceOpenMode.Writable);
            var filter = new WorkspaceSessionEnvelopeFilter(session.Manager);
            var python = new ControlledQueryTransport();
            var client = new JsonRpcClient(python);
            var gateway = new JsonRpcProductDataGateway(client);
            var sink = new FakeWebReplySink();
            var controller = new ProductDataRequestController(
                sink,
                sessionEnvelopeFilter: filter,
                traceError: traceError);
            controller.SetGateway(gateway);
            var planForwarded = new TaskCompletionSource<bool>(
                TaskCreationOptions.RunContinuationsAsynchronously);
            var releasePlan = new TaskCompletionSource<bool>(
                TaskCreationOptions.RunContinuationsAsynchronously);
            var forwarder = new ControlledProductSidecarForwarder(async (call, _) =>
            {
                if (call.Method == "field.change.plan")
                {
                    planForwarded.TrySetResult(true);
                    // The held plan answer must ignore the epoch token so the
                    // late response, not a cancellation, exercises the ledger.
                    if (holdPlanResponse)
                        await releasePlan.Task.ConfigureAwait(false);
                    return new ProductSidecarSuccess(
                        call.Wire.Clone(),
                        FieldChangeOwnerResponses.Plan(call.Parameters));
                }
                return new ProductSidecarSuccess(
                    call.Wire.Clone(),
                    call.Method == "field.change.apply"
                        ? FieldChangeOwnerResponses.Apply(call.Parameters)
                        : JsonSerializer.SerializeToElement(new { }));
            });
            controller.SetProductSidecarForwarder(forwarder);
            return new FieldProtectionHarness(
                session,
                opened,
                filter,
                python,
                client,
                gateway,
                forwarder,
                planForwarded,
                releasePlan,
                sink,
                controller);
        }

        public WorkspaceRegistryEntryV2 AddWorkspace(
            string displayName,
            string folder)
            => _session.AddWorkspace(displayName, folder);

        public async ValueTask DisposeAsync()
        {
            _gateway.Dispose();
            await _client.DisposeAsync();
            _filter.Dispose();
            _session.Dispose();
        }
    }

    private static class FieldChangeOwnerResponses
    {
        internal const string PlanId = "plan-field-protection";
        internal const string PlanHash = "sha256:field-protection";

        internal static JsonElement Plan(JsonElement parameters)
        {
            string action = parameters.GetProperty("action").GetString()!;
            string[] confirmations = action == "purge"
                ? ["backupReceipt", "fieldName"]
                : [];
            return JsonSerializer.SerializeToElement(new
            {
                contract = SchemaV2Contract.Name,
                planId = PlanId,
                planHash = PlanHash,
                expiresAt = "2026-08-20T12:00:00Z",
                intent = JsonSerializer.Deserialize<JsonElement>(
                    parameters.GetRawText()),
                before = (object?)null,
                after = (object?)null,
                classes = action == "purge" ? new[] { "danger" } : new[] { "display" },
                expectedSchemaRevision = "schema_1",
                expectedDataRevision = (long?)null,
                impact = new
                {
                    records = 0,
                    missing = 0,
                    ambiguous = 0,
                    failures = Array.Empty<object>(),
                    dependencies = Array.Empty<object>(),
                },
                steps = new[] { new { kind = "validate", details = new { } } },
                warnings = Array.Empty<object>(),
                errors = Array.Empty<object>(),
                confirmations,
                createsMigration = false,
                canApply = true,
            });
        }

        internal static JsonElement Apply(JsonElement parameters)
            => JsonSerializer.SerializeToElement(new
            {
                contract = SchemaV2Contract.Name,
                operationId = parameters.GetProperty("operationId").GetString(),
                planId = parameters.GetProperty("planId").GetString(),
                action = parameters.GetProperty("confirmations")
                    .EnumerateArray()
                    .Any(value => value.GetString() == "backupReceipt")
                        ? "purge"
                        : "update",
                tableId = "tbl_records",
                fieldId = "fld_title",
                schemaRevision = "schema_2",
                definition = (object?)null,
                migrationJobId = "",
            });
    }

    private sealed class ControlledQueryTransport : IJsonLineTransport
    {
        private readonly Channel<JsonElement?> _incoming =
            Channel.CreateUnbounded<JsonElement?>();
        private readonly TaskCompletionSource<string> _written =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        private string? _requestId;

        public int WriteCount { get; private set; }

        public Task<JsonElement?> ReadAsync(CancellationToken cancellationToken)
            => _incoming.Reader.ReadAsync(cancellationToken).AsTask();

        public Task WriteAsync(string line, CancellationToken cancellationToken)
        {
            using var request = JsonDocument.Parse(line);
            _requestId = request.RootElement.GetProperty("id").GetString();
            WriteCount++;
            _written.TrySetResult(_requestId!);
            return Task.CompletedTask;
        }

        public Task WaitForWriteAsync()
            => _written.Task.WaitAsync(TimeSpan.FromSeconds(2));

        public void CompleteResponse(JsonElement? result = null)
        {
            if (result is { } supplied)
            {
                _incoming.Writer.TryWrite(JsonSerializer.SerializeToElement(new
                {
                    jsonrpc = "2.0", id = _requestId, result = supplied,
                }));
                return;
            }
            using var response = JsonDocument.Parse(
                $$"""
                {
                  "jsonrpc": "2.0",
                  "id": "{{_requestId}}",
                  "result": {
                    "rows": [],
                    "nextCursor": null,
                    "hasMore": false,
                    "filteredRows": 0,
                    "totalRows": 0,
                    "querySnapshot": {
                      "workspaceId": "00000000000000000000000000000000",
                      "sessionId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                      "provider": "local",
                      "table": "tbl_records",
                      "schemaRevision": "schema_0001",
                      "dataRevision": 0,
                      "query": {"offset": 0, "limit": 100}
                    }
                  }
                }
                """);
            _incoming.Writer.TryWrite(response.RootElement.Clone());
        }

        public ValueTask DisposeAsync()
        {
            _incoming.Writer.TryComplete();
            return ValueTask.CompletedTask;
        }
    }

    private sealed class SessionFixture : IDisposable
    {
        public SessionFixture(
            bool blockProtection = false,
            Exception? protectionFailure = null)
        {
            Root = Path.Combine(
                Path.GetTempPath(),
                "vibetable-envelope-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(Root);
            Registry = new WorkspaceRegistry(Root);
            Protection = new BlockingProtectionHook(blockProtection, protectionFailure);
            RuntimeFactory = new FakeRuntimeFactory();
            Manager = new WorkspaceSessionManager(
                Registry,
                RuntimeFactory,
                Protection);
        }

        public string Root { get; }
        public WorkspaceRegistry Registry { get; }
        public BlockingProtectionHook Protection { get; }
        public FakeRuntimeFactory RuntimeFactory { get; }
        public WorkspaceSessionManager Manager { get; }

        public WorkspaceRegistryEntryV2 AddWorkspace(
            string displayName,
            string folder)
        {
            var result = WorkspaceLayout.Create(
                Path.Combine(Root, folder),
                displayName,
                WorkspaceStorageMode.Direct,
                WorkspaceEncryptionMode.Convenient);
            return Registry.Register(new WorkspaceRegistryEntryV2
            {
                ContractVersion = WorkspaceV2Json.ContractVersion,
                WorkspaceId = result.Manifest.WorkspaceId,
                DisplayName = displayName,
                SelectedRoot = result.SelectedRoot,
                ActivityRoot = null,
                StorageKind = WorkspaceStorageKind.Fixed,
                CoordinationStrength = WorkspaceCoordinationStrength.Strong,
                LastOpenedAt = null,
                LastKnownHealth = WorkspaceHealth.Healthy,
                LastSnapshotAt = null,
                LastSyncAt = null,
                PendingSync = false,
            });
        }

        public void Dispose()
        {
            Manager.DisposeAsync().AsTask().GetAwaiter().GetResult();
            try
            {
                if (Directory.Exists(Root))
                    Directory.Delete(Root, recursive: true);
            }
            catch
            {
                // Best effort.
            }
        }
    }

    private sealed class BlockingProtectionHook(
        bool blocked,
        Exception? throwOnCapture = null)
        : IWorkspaceProtectionReceiptHook
    {
        private readonly TaskCompletionSource<bool> _entered =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource<bool> _release =
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Task Entered => _entered.Task;
        public int CallCount { get; private set; }
        public ProtectionSnapshotReceipt? LastReceipt { get; private set; }

        public async Task ProtectAsync(
            Guid workspaceId,
            ulong sessionEpoch,
            string reason,
            CancellationToken cancellationToken)
        {
            _ = await CaptureCoreAsync(cancellationToken);
        }

        public Task<ProtectionSnapshotReceipt> CaptureAsync(
            Guid workspaceId,
            ulong sessionEpoch,
            string reason,
            CancellationToken cancellationToken)
            => CaptureCoreAsync(cancellationToken);

        private async Task<ProtectionSnapshotReceipt> CaptureCoreAsync(
            CancellationToken cancellationToken)
        {
            CallCount++;
            _entered.TrySetResult(true);
            if (throwOnCapture is not null)
                throw throwOnCapture;
            if (blocked)
                await _release.Task.WaitAsync(cancellationToken);
            var receipt = new ProtectionSnapshotReceipt(
                new Guid(CallCount, 0, 0, new byte[8]),
                (ulong)CallCount);
            LastReceipt = receipt;
            return receipt;
        }

        public void Release() => _release.TrySetResult(true);
    }

    private sealed class FakeRuntimeFactory : IWorkspaceRuntimeFactory
    {
        public Guid? FailNextStartFor { get; set; }

        public IWorkspaceRuntime Create(
            WorkspaceRegistryEntryV2 workspace,
            ulong sessionEpoch)
        {
            bool fail = FailNextStartFor == workspace.WorkspaceId;
            if (fail)
                FailNextStartFor = null;
            return new FakeRuntime(workspace.WorkspaceId, sessionEpoch, fail);
        }
    }

    private sealed class FakeRuntime(
        Guid workspaceId,
        ulong sessionEpoch,
        bool failStart) : IWorkspaceRuntime
    {
        public Guid WorkspaceId { get; } = workspaceId;
        public ulong SessionEpoch { get; } = sessionEpoch;
        public Task StartAsync(
            WorkspaceOpenMode mode,
            WorkspaceActivationBudget budget)
            => failStart
                ? Task.FromException(
                    new InvalidOperationException("injected start failure"))
                : Task.CompletedTask;
        public Task VerifyAsync(WorkspaceActivationBudget budget)
            => Task.CompletedTask;
        public Task DrainAsync(CancellationToken cancellationToken)
            => Task.CompletedTask;
        public Task StopAsync(CancellationToken cancellationToken)
            => Task.CompletedTask;
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }
}
