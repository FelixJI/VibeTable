using System.Text.Json;
using VibeTable.Contracts;
using VibeTable.Desktop.Services;
using VibeTable.Infrastructure.Rpc;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class GridRequestControllerTests
{
    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task WindowNotificationsReturnTheRequestedWindowIdEvenOnFailure(bool fail)
    {
        var initial = new TablePage("records", [], [], 0, 100, 150, "remote",
            NextCursor: "next", HasMore: true);
        var gateway = new FakeTableRpcGateway();
        gateway.CursorOpenOverride = (_, _, _) => fail
            ? Task.FromException<TablePage>(new InvalidOperationException("Cannot read"))
            : Task.FromResult(initial);
        gateway.CursorFetchOverride = (_, _) =>
            Task.FromException<TablePage>(new InvalidOperationException("Cannot continue"));
        var time = new ManualTimeProvider();
        var sink = new FakeWebReplySink();
        var controller = new GridRequestController(new GridStateCoordinator(gateway, _ => { }, time), sink);
        Task Send(string type, object payload) => controller.DispatchAsync(
            new RoutedWebRequest(type, null, JsonSerializer.SerializeToElement(payload), string.Empty));

        var request = Send("table.queryRequested", new { table = "records", query = new { }, windowRequestId = "first" });
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        await request.WaitAsync(TimeSpan.FromSeconds(2));

        var reply = sink.Replies.Single();
        Assert.IsNull(reply.RequestId);
        Assert.AreEqual(fail ? "operation.failed" : "table.datasetReady", reply.Type);
        Assert.AreEqual("first", JsonSerializer.SerializeToElement(reply.Payload, JsonSerializerOptions.Web)
            .GetProperty("windowRequestId").GetString());
        if (fail) return;

        await Send("table.cursorRequested", new { cursor = "next", windowRequestId = "second" })
            .WaitAsync(TimeSpan.FromSeconds(2));
        var error = sink.Replies.Last();
        Assert.AreEqual("operation.failed", error.Type);
        var payload = JsonSerializer.SerializeToElement(error.Payload, JsonSerializerOptions.Web);
        Assert.AreEqual("query.cursor", payload.GetProperty("operation").GetString());
        Assert.AreEqual("second", payload.GetProperty("windowRequestId").GetString());
    }

    [TestMethod]
    public async Task CorrelatedQueryReturnsOnePageWithoutDatasetBroadcast()
    {
        var gateway = new FakeTableRpcGateway();
        var page = new TablePage("records", [], [], 0, 100, 0, "remote");
        gateway.CursorOpenResults["records"] = page;
        var time = new ManualTimeProvider();
        var notifications = new List<TableNotification>();
        var coordinator = new GridStateCoordinator(gateway, notifications.Add, time);
        var sink = new FakeWebReplySink();
        var controller = new GridRequestController(coordinator, sink);
        using var payload = JsonDocument.Parse("""{"table":"records","query":{"filters":[]}}""");

        Task request = controller.DispatchAsync(new RoutedWebRequest(
            "table.queryRequested", "query-recovery", payload.RootElement, string.Empty));
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        await request.WaitAsync(TimeSpan.FromSeconds(2));

        Assert.AreEqual(1, sink.Replies.Count, "The correlated query must settle its requester.");
        var reply = sink.Replies.Single();
        Assert.AreEqual("table.pageLoaded", reply.Type);
        Assert.AreEqual("query-recovery", reply.RequestId);
        Assert.AreSame(page, reply.Payload);
        Assert.IsFalse(JsonSerializer.SerializeToElement(reply.Payload, JsonSerializerOptions.Web)
            .TryGetProperty("editSchema", out _));
        Assert.AreEqual(0, notifications.Count, "The same result must not also be broadcast.");
    }

    [TestMethod]
    [DataRow("refresh", "table.pageLoaded", true)]
    [DataRow(null, "table.datasetReady", false)]
    public async Task QueryWithEditSchemaReturnsOneMatchingProjection(
        string? requestId, string replyType, bool grouped)
    {
        var gateway = new FakeTableRpcGateway();
        var snapshot = new QuerySnapshot(
            "cursor", "digest", "db", "records", "schema-2", 8, new Dictionary<string, object?>());
        var page = new TablePage(
            "records", [], [new() { ["rowKey"] = 1 }, new() { ["rowKey"] = 2 }],
            0, 100, 50, "remote", 12, snapshot,
            new MutationRevision("pocketbase", "schema-2", 8), NextCursor: "opaque-2", HasMore: true);
        var schema = new EditSchemaResult("records", "schema-2", "pocketbase-record-id", true, true, []);
        gateway.SelectionProjectionResults["records"] = new TableSelectionProjection(page, schema);
        gateway.CursorOpenResults["records"] = page;
        gateway.QueryWindowResults["records"] = page with
        {
            Rows = [new() { ["rowKey"] = 1 }],
            Limit = 1,
            GroupRows = [new GroupRow(["open"], 12, [])],
            GroupOffset = 10,
            GroupLimit = 5,
        };
        var time = new ManualTimeProvider();
        var sink = new FakeWebReplySink();
        var controller = new GridRequestController(
            new GridStateCoordinator(gateway, n => TableNotificationPresenter.Post(sink, n), time), sink);
        var query = JsonSerializer.SerializeToElement(new
        {
            keyword = "active",
            filters = new[] { new { field = "status", @operator = "eq", value = "open" } },
            groups = grouped ? [new { field = "status" }] : Array.Empty<object>(),
            groupOffset = grouped ? 10 : 0,
        });
        var payload = JsonSerializer.SerializeToElement(new { table = "records", query, includeEditSchema = true });

        Task request = controller.DispatchAsync(new RoutedWebRequest(
            "table.queryRequested", requestId, payload, string.Empty));
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        await request.WaitAsync(TimeSpan.FromSeconds(2));

        var reply = sink.Replies.Single();
        Assert.AreEqual(replyType, reply.Type);
        Assert.AreEqual(requestId, reply.RequestId);
        JsonElement wire = JsonSerializer.SerializeToElement(reply.Payload, JsonSerializerOptions.Web);
        Assert.AreEqual("opaque-2", wire.GetProperty("nextCursor").GetString());
        Assert.IsTrue(wire.TryGetProperty("editSchema", out JsonElement editSchema));
        Assert.AreEqual("records", editSchema.GetProperty("table").GetString());
        Assert.AreEqual("schema-2", editSchema.GetProperty("schemaRevision").GetString());
        Assert.IsTrue(editSchema.GetProperty("editable").GetBoolean());
        Assert.HasCount(grouped ? 2 : 1, gateway.RawViewQueries);
        Assert.IsTrue(JsonElement.DeepEquals(query, gateway.RawViewQueries[0]));
        Assert.AreEqual(100, wire.GetProperty("limit").GetInt32());
        Assert.AreEqual(2, wire.GetProperty("rows")[1].GetProperty("rowKey").GetInt32());
        if (grouped)
        {
            Assert.AreEqual(1, gateway.RawViewQueries[1].GetProperty("limit").GetInt32());
            Assert.AreEqual(12, wire.GetProperty("groupRows")[0].GetProperty("count").GetInt32());
            Assert.AreEqual(10, wire.GetProperty("groupOffset").GetInt32());
            Assert.AreEqual(5, wire.GetProperty("groupLimit").GetInt32());
        }
    }

    [TestMethod]
    [DataRow("other", "schema-2", 8)]
    [DataRow("records", "schema-1", 8)]
    [DataRow("records", "schema-2", 9)]
    [DataRow("records", "schema-2", null)]
    public async Task QueryWithEditSchemaRejectsMismatchedProjection(string schemaTable, string revision, int? dataRevision)
    {
        var gateway = new FakeTableRpcGateway();
        var snapshot = new QuerySnapshot(
            "cursor", "digest", "db", "records", "schema-2", 8, new Dictionary<string, object?>());
        var page = new TablePage("records", [], [], 0, 100, 0, "remote", QuerySnapshot: snapshot,
            Revision: dataRevision is int version ? new MutationRevision("pocketbase", "schema-2", version) : null);
        gateway.CursorOpenResults["records"] = page;
        gateway.SelectionProjectionResults["records"] = new TableSelectionProjection(
            page, new EditSchemaResult(schemaTable, revision, "pocketbase-record-id", true, true, []));
        var time = new ManualTimeProvider();
        var sink = new FakeWebReplySink();
        var controller = new GridRequestController(new GridStateCoordinator(gateway, _ => { }, time), sink);
        using var payload = JsonDocument.Parse(
            """{"table":"records","query":{"keyword":"active"},"includeEditSchema":true}""");

        Task request = controller.DispatchAsync(new RoutedWebRequest(
            "table.queryRequested", "refresh", payload.RootElement, string.Empty));
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        await request.WaitAsync(TimeSpan.FromSeconds(2));

        var reply = sink.Replies.Single();
        Assert.AreEqual("operation.failed", reply.Type);
        Assert.AreEqual("refresh", reply.RequestId);
    }

    [TestMethod]
    public async Task UncorrelatedQueryRetainsTransientRecoveryUnderItsLease()
    {
        var gateway = new FakeTableRpcGateway();
        var page = new TablePage("records", [], [], 0, 100, 0, "remote");
        int calls = 0;
        gateway.CursorOpenOverride = (_, _, _) => ++calls == 1
            ? Task.FromException<TablePage>(new BackendUnavailableException(
                "The host Product RPC binding is no longer current."))
            : Task.FromResult(page);
        var time = new ManualTimeProvider();
        var notifications = new List<TableNotification>();
        var coordinator = new GridStateCoordinator(gateway, notifications.Add, time);
        var sink = new FakeWebReplySink();
        var controller = new GridRequestController(coordinator, sink);
        using var payload = JsonDocument.Parse("""{"table":"records","query":{}}""");
        Task request = controller.DispatchAsync(new RoutedWebRequest(
            "table.queryRequested", null, payload.RootElement, string.Empty));
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        time.Advance(TimeSpan.FromMilliseconds(250));
        await request.WaitAsync(TimeSpan.FromSeconds(2));

        Assert.AreEqual(2, calls,
            "Uncorrelated renderer queries must retain the notify transient recovery.");
        var reply = sink.Replies.Single();
        Assert.AreEqual("table.datasetReady", reply.Type);
        Assert.IsFalse(JsonSerializer.SerializeToElement(reply.Payload, JsonSerializerOptions.Web)
            .TryGetProperty("editSchema", out _));
        Assert.AreEqual(0, notifications.Count,
            "The controller owns delivery under its epoch lease.");
    }

    [TestMethod]
    public async Task ReselectingTheTableStartsANewCursorEvenWhileTheOldWindowIsInFlight()
    {
        var old = new TaskCompletionSource<TablePage>(TaskCreationOptions.RunContinuationsAsynchronously);
        var next = new TablePage("records", [], [], 500, 500, 501, "remote");
        var gateway = new FakeTableRpcGateway
        {
            ListTablesResult = new TableSummary(["records"], [], TestDisplayNames.For("records")),
            CursorFetchOverride = (cursor, _) => cursor == "old" ? old.Task : Task.FromResult(next),
        };
        var first = new TablePage("records", [], [], 0, 500, 501, "remote",
            NextCursor: "old", HasMore: true);
        gateway.CursorOpenResults["records"] = first;
        gateway.SelectionProjectionResults["records"] = new TableSelectionProjection(
            first with { NextCursor = "new" },
            new EditSchemaResult("records", "s", "pocketbase-record-id", true, true, []));
        var workspace = new TableWorkspaceService(gateway);
        await workspace.RefreshKnownTablesAsync(CancellationToken.None);
        var selected = new List<TableNotification>();
        workspace.Notification += selected.Add;
        var time = new ManualTimeProvider();
        var sink = new FakeWebReplySink();
        var coordinator = new GridStateCoordinator(gateway, n => TableNotificationPresenter.Post(sink, n), time);
        using var dispatcher = new WorkspaceRequestDispatcher(workspace, new FakeDatabasePicker(null), sink, coordinator);
        Task Send(string type, object payload) => dispatcher.DispatchAsyncForTesting(
            new RoutedWebRequest(type, null, JsonSerializer.SerializeToElement(payload), string.Empty));

        var query = Send("table.queryRequested", new { table = "records", query = new { limit = 500 } });
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        await query.WaitAsync(TimeSpan.FromSeconds(2));
        var pending = Send("table.cursorRequested", new { cursor = "old" });
        CollectionAssert.AreEqual(new[] { "old" }, gateway.CursorFetchCalls);
        await Send("table.selected", new { table = "records" });
        Assert.AreEqual("new", selected.Single(item => item.Type == "table.datasetReady").Page?.NextCursor);
        await Send("table.cursorRequested", new { cursor = "new" }).WaitAsync(TimeSpan.FromSeconds(2));
        old.SetResult(first);
        await pending.WaitAsync(TimeSpan.FromSeconds(2));

        CollectionAssert.AreEqual(new[] { "old", "new" }, gateway.CursorFetchCalls);
        var reply = sink.Replies.Single(item => item.Type == "table.windowLoaded");
        Assert.AreEqual(500, JsonSerializer.SerializeToElement(reply.Payload, JsonSerializerOptions.Web)
            .GetProperty("offset").GetInt32());
        Assert.IsFalse(sink.Replies.Any(item => item.Type == "operation.failed"));
    }

    [TestMethod]
    public async Task CursorNotificationRetainsTransientRecoveryThroughController()
    {
        var gateway = new FakeTableRpcGateway();
        gateway.CursorOpenResults["records"] = new TablePage(
            "records", [], [], 0, 100, 0, "remote", NextCursor: "opaque-2", HasMore: true);
        var window = new TablePage("records", [], [], 100, 100, 0, "remote");
        int fetches = 0;
        gateway.CursorFetchOverride = (_, _) => ++fetches == 1
            ? Task.FromException<TablePage>(new BackendUnavailableException(
                "The host Product RPC binding is no longer current."))
            : Task.FromResult(window);
        var time = new ManualTimeProvider();
        var notifications = new List<TableNotification>();
        var coordinator = new GridStateCoordinator(gateway, notifications.Add, time);
        var sink = new FakeWebReplySink();
        var controller = new GridRequestController(coordinator, sink);
        using var query = JsonDocument.Parse("""{"table":"records","query":{}}""");
        Task queryRequest = controller.DispatchAsync(new RoutedWebRequest(
            "table.queryRequested", "cursor-setup", query.RootElement, string.Empty));
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        await queryRequest.WaitAsync(TimeSpan.FromSeconds(2));

        var routed = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(routed.Add) { IsReady = true };
        var rejection = router.Route(
            """{"type":"table.cursorRequested","payload":{"cursor":"opaque-2"}}""");
        Assert.IsNull(rejection);
        Task cursorRequest = controller.DispatchAsync(routed.Single());
        time.Advance(TimeSpan.FromMilliseconds(250));
        await cursorRequest.WaitAsync(TimeSpan.FromSeconds(2));

        Assert.AreEqual(2, fetches,
            "Cursor notifications must retain the notify transient recovery.");
        var reply = sink.Replies.Single(r => r.Type == "table.windowLoaded");
        Assert.IsNull(reply.RequestId);
        Assert.IsFalse(JsonSerializer.SerializeToElement(reply.Payload, JsonSerializerOptions.Web)
            .TryGetProperty("editSchema", out _));
        Assert.AreEqual(0, notifications.Count,
            "The controller owns delivery under its epoch lease.");
    }

    [TestMethod]
    public async Task UncorrelatedQuerySurfacesSingleFailureAfterRecoveryWindow()
    {
        var gateway = new FakeTableRpcGateway();
        gateway.CursorOpenOverride = (_, _, _) =>
            Task.FromException<TablePage>(new BackendUnavailableException(
                "The host Product RPC binding is no longer current."));
        var time = new ManualTimeProvider();
        var notifications = new List<TableNotification>();
        var coordinator = new GridStateCoordinator(gateway, notifications.Add, time);
        var sink = new FakeWebReplySink();
        var controller = new GridRequestController(coordinator, sink);
        using var payload = JsonDocument.Parse("""{"table":"records","query":{}}""");
        Task request = controller.DispatchAsync(new RoutedWebRequest(
            "table.queryRequested", null, payload.RootElement, string.Empty));
        time.Advance(TimeSpan.FromSeconds(10));
        await request.WaitAsync(TimeSpan.FromSeconds(2));

        Assert.IsTrue(gateway.QueryWindowCalls.Count >= 2,
            "The recovering read must retry within the bounded window.");
        var failure = sink.Replies.Single();
        Assert.AreEqual("operation.failed", failure.Type);
        StringAssert.Contains(
            JsonSerializer.Serialize(failure.Payload), "\"operation\":\"query\"");
        Assert.AreEqual(0, notifications.Count,
            "The coordinator must not double-broadcast the controller's failure.");
    }

    [TestMethod]
    public async Task UncorrelatedQuerySurfacesNonTransientFailureOnce()
    {
        var gateway = new FakeTableRpcGateway();
        gateway.CursorOpenOverride = (_, _, _) =>
            Task.FromException<TablePage>(
                new InvalidOperationException("The table read is corrupt."));
        var time = new ManualTimeProvider();
        var notifications = new List<TableNotification>();
        var coordinator = new GridStateCoordinator(gateway, notifications.Add, time);
        var sink = new FakeWebReplySink();
        var controller = new GridRequestController(coordinator, sink);
        using var payload = JsonDocument.Parse("""{"table":"records","query":{}}""");
        Task request = controller.DispatchAsync(new RoutedWebRequest(
            "table.queryRequested", null, payload.RootElement, string.Empty));
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        await request.WaitAsync(TimeSpan.FromSeconds(2));

        Assert.AreEqual(1, gateway.QueryWindowCalls.Count,
            "Non-transient failures must not be retried.");
        var failure = sink.Replies.Single();
        Assert.AreEqual("operation.failed", failure.Type);
        Assert.AreEqual(0, notifications.Count);
    }

    [TestMethod]
    public async Task ClosedSessionRetiresRecoveringUncorrelatedQueryWithoutLateDelivery()
    {
        var gateway = new FakeTableRpcGateway();
        var page = new TablePage("records", [], [], 0, 100, 0, "remote");
        int calls = 0;
        gateway.CursorOpenOverride = (_, _, _) => ++calls == 1
            ? Task.FromException<TablePage>(new BackendUnavailableException(
                "The host Product RPC binding is no longer current."))
            : Task.FromResult(page);
        var time = new ManualTimeProvider();
        var notifications = new List<TableNotification>();
        var coordinator = new GridStateCoordinator(gateway, notifications.Add, time);
        var sink = new FakeWebReplySink();
        using var session = new CancellationTokenSource();
        var controller = new GridRequestController(coordinator, sink, () => session.Token);
        using var payload = JsonDocument.Parse("""{"table":"records","query":{}}""");
        Task request = controller.DispatchAsync(new RoutedWebRequest(
            "table.queryRequested", null, payload.RootElement, string.Empty));
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));

        session.Cancel();
        time.Advance(TimeSpan.FromMilliseconds(250));
        await request.WaitAsync(TimeSpan.FromSeconds(2));

        Assert.AreEqual(1, calls,
            "A closed session must not retry the recovering read.");
        Assert.AreEqual(0, sink.Replies.Count, "No late success may be delivered.");
        Assert.AreEqual(0, notifications.Count, "No late failure may be delivered.");
    }

    [TestMethod]
    public async Task CorrelatedQueryFailsOnceWithoutNotifyRecovery()
    {
        var gateway = new FakeTableRpcGateway();
        gateway.CursorOpenOverride = (_, _, _) =>
            Task.FromException<TablePage>(new BackendUnavailableException(
                "The host Product RPC binding is no longer current."));
        var time = new ManualTimeProvider();
        var notifications = new List<TableNotification>();
        var coordinator = new GridStateCoordinator(gateway, notifications.Add, time);
        var sink = new FakeWebReplySink();
        var controller = new GridRequestController(coordinator, sink);
        using var payload = JsonDocument.Parse("""{"table":"records","query":{}}""");
        Task request = controller.DispatchAsync(new RoutedWebRequest(
            "table.queryRequested", "q-1", payload.RootElement, string.Empty));
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        await request.WaitAsync(TimeSpan.FromSeconds(2));

        Assert.AreEqual(1, gateway.QueryWindowCalls.Count,
            "Correlated queries keep their single-attempt rejection contract.");
        var reply = sink.Replies.Single();
        Assert.AreEqual("operation.failed", reply.Type);
        Assert.AreEqual("q-1", reply.RequestId);
        Assert.AreEqual(0, notifications.Count);
    }

    [TestMethod]
    public async Task DispatchAsync_ForwardsOpaqueQueryAndCursorAcrossControllerInterface()
    {
        var gateway = new FakeTableRpcGateway();
        var snapshot = new QuerySnapshot(
            "snapshot-1",
            "digest-1",
            "database-1",
            "records",
            "schema-1",
            7,
            new Dictionary<string, object?>());
        gateway.QueryWindowResults["records"] = new TablePage(
            "records",
            Array.Empty<ColumnSchema>(),
            Array.Empty<Dictionary<string, object?>>(),
            0,
            100,
            0,
            "remote",
            0,
            snapshot,
            NextCursor: "cursor-2",
            HasMore: true);
        gateway.CursorPageResults["cursor-2"] = new TablePage(
            "records",
            Array.Empty<ColumnSchema>(),
            Array.Empty<Dictionary<string, object?>>(),
            0,
            100,
            0,
            "remote",
            0,
            snapshot,
            NextCursor: null,
            HasMore: false);
        var coordinator = new GridStateCoordinator(gateway, _ => { });
        var controller = new GridRequestController(coordinator, new FakeWebReplySink());
        using var query = JsonDocument.Parse(
            """{"table":"records","query":{"filters":[],"extension":"opaque"}}""");

        await controller.DispatchAsync(new RoutedWebRequest(
            "table.queryRequested",
            "query-1",
            query.RootElement.Clone(),
            string.Empty));
        await Task.Delay(GridStateCoordinator.QueryDebounceMs + 100);
        using var cursor = JsonDocument.Parse("""{"cursor":"cursor-2"}""");
        await controller.DispatchAsync(new RoutedWebRequest(
            "table.cursorRequested",
            "cursor-1",
            cursor.RootElement.Clone(),
            string.Empty));
        await Task.Delay(100);

        Assert.AreEqual(
            "opaque",
            gateway.RawViewQueries.Single().GetProperty("extension").GetString());
        CollectionAssert.AreEqual(new[] { "cursor-2" }, gateway.CursorFetchCalls);
    }

    [TestMethod]
    public async Task CancelledSessionRetiresDebouncedCorrelatedRequestWithoutReadingOrReplying()
    {
        var gateway = new FakeTableRpcGateway();
        var time = new ManualTimeProvider();
        var notifications = new List<TableNotification>();
        var coordinator = new GridStateCoordinator(gateway, notifications.Add, time);
        var sink = new FakeWebReplySink();
        using var session = new CancellationTokenSource();
        var controller = new GridRequestController(coordinator, sink, () => session.Token);
        using var payload = JsonDocument.Parse("""{"table":"records","query":{}}""");
        Task request = controller.DispatchAsync(new RoutedWebRequest(
            "table.queryRequested", "cancel-before-read", payload.RootElement, string.Empty));

        session.Cancel();
        await request.WaitAsync(TimeSpan.FromSeconds(2));
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));

        Assert.AreEqual(0, gateway.QueryWindowCalls.Count);
        Assert.AreEqual(0, sink.Replies.Count);
        Assert.AreEqual(0, notifications.Count);
    }

    [TestMethod]
    public async Task DispatchAsync_OwnsStableConfigurationPayloadAndTypeFailures()
    {
        var sink = new FakeWebReplySink();
        var controller = new GridRequestController(null, sink);
        using var empty = JsonDocument.Parse("{}");

        await controller.DispatchAsync(new RoutedWebRequest(
            "table.queryRequested",
            "query-unconfigured",
            empty.RootElement.Clone(),
            string.Empty));
        await controller.DispatchAsync(new RoutedWebRequest(
            "grid.unknownRequested",
            "unknown",
            empty.RootElement.Clone(),
            string.Empty));

        string first = JsonSerializer.Serialize(sink.Replies[0].Payload);
        string second = JsonSerializer.Serialize(sink.Replies[1].Payload);
        StringAssert.Contains(first, "NOT_CONFIGURED");
        StringAssert.Contains(second, "UNKNOWN_TYPE");
    }
}
