using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using VibeTable.Contracts;
using VibeTable.Desktop.Services;
using VibeTable.Infrastructure.Rpc;

namespace VibeTable.Desktop.Tests;

/// <summary>
/// Unit tests for <see cref="GridStateCoordinator"/>.
/// </summary>
/// <remarks>
/// Covers:
/// <list type="bullet">
/// <item>Debounce search/filter by 250 ms.</item>
/// <item>Cancel superseded reads (stale generation).</item>
/// <item>Ignore stale responses by request generation.</item>
/// <item>Selection snapshot produced only after reconciliation; invalidated on
/// query/schema/data revision change.</item>
/// </list>
/// </remarks>
[TestClass]
public sealed class GridStateCoordinatorTests
{
    private static TableNotification CaptureNotification(FakeTableRpcGateway gateway)
    {
        TableNotification? captured = null;
        var coordinator = new GridStateCoordinator(gateway, n => captured = n);
        return captured!;
    }

    private static GridStateCoordinator NewCoordinator(
        FakeTableRpcGateway gateway,
        Action<TableNotification>? notify = null,
        TimeProvider? timeProvider = null)
    {
        var coordinator = new GridStateCoordinator(
            gateway,
            n => notify?.Invoke(n),
            timeProvider);
        return coordinator;
    }

    private static TablePage SamplePage(string table, int totalRows, string mode = "remote")
        => new(
            Table: table,
            Columns: new[] { new ColumnSchema("id", "id", "integer", false, false) },
            Rows: Enumerable.Range(1, totalRows)
                .Select(id => new Dictionary<string, object?> { ["rowKey"] = id })
                .ToArray(),
            Offset: 0,
            Limit: 100,
            TotalRows: totalRows,
            Mode: mode);

    private static JsonElement Query(int limit = 100)
        => JsonSerializer.SerializeToElement(new
        {
            keyword = "",
            filters = Array.Empty<object>(),
            sorts = Array.Empty<object>(),
            offset = 0,
            limit,
        });

    [TestMethod]
    public async Task ResetForTableChangeReleasesPendingDebounceAndCancelsItsWaiter()
    {
        var gateway = new FakeTableRpcGateway();
        var time = new ManualTimeProvider();
        var coordinator = NewCoordinator(gateway, timeProvider: time);
        Task<TablePage> waiting = coordinator.RequestQueryAsync("contracts", Query(), CancellationToken.None);
        Assert.AreEqual(1, time.ScheduledTimerCount);
        coordinator.ResetForTableChange();
        coordinator.ResetForTableChange();
        Assert.AreEqual(0, time.ScheduledTimerCount, "Retiring the coordinator must release the timer, not just cancel its token.");
        await Assert.ThrowsAsync<OperationCanceledException>(() => waiting.WaitAsync(TimeSpan.FromSeconds(2)));
        time.Advance(TimeSpan.FromSeconds(1));
        Assert.IsEmpty(gateway.QueryWindowCalls);
    }
    [TestMethod]
    public void RequestQuery_Debounces_RapidRequests_IntoOne()
    {
        var gateway = new FakeTableRpcGateway();
        gateway.DatabaseOpenResults["db"] =
            new DatabaseOpenResult(
                new[] { "contracts" },
                Array.Empty<string>(),
                TestDisplayNames.For("contracts"));
        gateway.QueryWindowResults["contracts"] = SamplePage("contracts", 3);
        var time = new ManualTimeProvider();
        var coordinator = NewCoordinator(gateway, timeProvider: time);

        // Fire 5 rapid query requests within the debounce window.
        for (int i = 0; i < 5; i++)
        {
            coordinator.RequestQuery("contracts", Query(limit: 100));
        }
        Assert.AreEqual(1, time.ScheduledTimerCount);
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs - 1));
        Assert.AreEqual(0, gateway.QueryWindowCalls.Count);
        time.Advance(TimeSpan.FromMilliseconds(1));

        Assert.AreEqual(1, gateway.QueryWindowCalls.Count,
            "rapid queries should coalesce into one debounced read");
    }

    [TestMethod]
    public void NotifyQueryRecoversFromTransientBackendUnavailableWithoutSurfacingFailure()
    {
        var gateway = new FakeTableRpcGateway();
        TablePage page = SamplePage("contracts", 3);
        int calls = 0;
        gateway.CursorOpenOverride = (_, _, _) =>
        {
            calls += 1;
            return calls == 1
                ? Task.FromException<TablePage>(new BackendUnavailableException(
                    "The host Product RPC binding is no longer current."))
                : Task.FromResult(page);
        };
        var time = new ManualTimeProvider();
        var notifications = new List<TableNotification>();
        var coordinator = NewCoordinator(gateway, notifications.Add, time);

        coordinator.RequestQuery("contracts", Query());
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        time.Advance(TimeSpan.FromMilliseconds(250));

        Assert.AreEqual(2, gateway.QueryWindowCalls.Count,
            "the notify-path load should retry the transient failure once");
        Assert.AreEqual(1, notifications.Count(n => n.Type == "table.datasetReady"),
            "the recovered page must still reach the renderer");
        Assert.AreEqual(0, notifications.Count(n => n.Type == "operation.failed"),
            "a transient rebinding must not surface operation.failed");
    }

    [TestMethod]
    public void NotifyQuerySurfacesOperationFailedOnlyAfterTheRecoveryWindow()
    {
        var gateway = new FakeTableRpcGateway();
        gateway.CursorOpenOverride = (_, _, _) =>
            Task.FromException<TablePage>(new BackendUnavailableException(
                "The host Product RPC binding is no longer current."));
        var time = new ManualTimeProvider();
        var notifications = new List<TableNotification>();
        var coordinator = NewCoordinator(gateway, notifications.Add, time);

        coordinator.RequestQuery("contracts", Query());
        time.Advance(TimeSpan.FromSeconds(10));

        Assert.IsTrue(gateway.QueryWindowCalls.Count >= 2,
            "the notify-path load must retry within the recovery window");
        Assert.AreEqual(1, notifications.Count(n => n.Type == "operation.failed"),
            "an exhausted recovery window surfaces exactly one failure");
        Assert.AreEqual(0, notifications.Count(n => n.Type == "table.datasetReady"));
        TableNotification failure = notifications.Single(n => n.Type == "operation.failed");
        Assert.AreEqual("query", failure.MutationResult?.Kind);
    }

    [TestMethod]
    public async Task CorrelatedQueryDoesNotRetryTransientFailures()
    {
        var gateway = new FakeTableRpcGateway();
        gateway.CursorOpenOverride = (_, _, _) =>
            Task.FromException<TablePage>(new BackendUnavailableException(
                "The host Product RPC binding is no longer current."));
        var time = new ManualTimeProvider();
        var coordinator = NewCoordinator(gateway, null, time);

        Task<TablePage> query = coordinator.RequestQueryAsync(
            "contracts", Query(), CancellationToken.None);
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));

        await Assert.ThrowsAsync<BackendUnavailableException>(
            () => query.WaitAsync(TimeSpan.FromSeconds(2)));
        Assert.AreEqual(1, gateway.QueryWindowCalls.Count,
            "correlated queries keep their single-attempt rejection contract");
    }

    [TestMethod]
    public async Task CorrelatedQuerySupersededBeforeDebounceCompletesWithoutStartingARead()
    {
        var gateway = new FakeTableRpcGateway();
        gateway.CursorOpenResults["contracts"] = SamplePage("contracts", 1);
        var time = new ManualTimeProvider();
        var notifications = new List<TableNotification>();
        var coordinator = NewCoordinator(gateway, notifications.Add, time);

        Task<TablePage> old = coordinator.RequestQueryAsync("contracts", Query(), CancellationToken.None);
        coordinator.RequestQuery("contracts", Query());
        await Assert.ThrowsAsync<OperationCanceledException>(() => old.WaitAsync(TimeSpan.FromSeconds(2)));
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));

        Assert.AreEqual(1, gateway.QueryWindowCalls.Count);
        Assert.AreEqual("table.datasetReady", notifications.Single().Type);
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task CorrelatedQuerySupersededDuringReadCannotBroadcastLateCompletion(bool fails)
    {
        // Synchronous completion makes the ignored gateway continuation part of this observation.
        var pending = new TaskCompletionSource<TablePage>();
        var current = SamplePage("contracts", 2);
        int reads = 0;
        var gateway = new FakeTableRpcGateway
        {
            CursorOpenOverride = (_, _, _) => ++reads == 1 ? pending.Task : Task.FromResult(current),
        };
        var time = new ManualTimeProvider();
        var notifications = new List<TableNotification>();
        var coordinator = NewCoordinator(gateway, notifications.Add, time);
        Task<TablePage> old = coordinator.RequestQueryAsync("contracts", Query(), CancellationToken.None);
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        Assert.AreEqual(1, reads);
        Task<TablePage> next = coordinator.RequestQueryAsync("contracts", Query(), CancellationToken.None);
        await Assert.ThrowsAsync<OperationCanceledException>(() => old.WaitAsync(TimeSpan.FromSeconds(2)));
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        Assert.AreSame(current, await next.WaitAsync(TimeSpan.FromSeconds(2)));

        if (fails) pending.SetException(new InvalidOperationException("retired read failed"));
        else pending.SetResult(SamplePage("contracts", 1));

        Assert.AreEqual(2, reads);
        Assert.AreEqual(0, notifications.Count);
    }

    [TestMethod]
    public async Task CorrelatedGroupedQueryRejectsInconsistentRevisionsWithoutBroadcasting()
    {
        var gateway = new FakeTableRpcGateway();
        gateway.CursorOpenResults["contracts"] = SamplePage("contracts", 1) with
        {
            QuerySnapshot = new QuerySnapshot("cursor", "digest", "db-identity", "contracts", "schema-1", 7, new Dictionary<string, object?>()),
        };
        gateway.QueryWindowResults["contracts"] = SamplePage("contracts", 1) with
        {
            QuerySnapshot = new QuerySnapshot("groups", "digest", "db-identity", "contracts", "schema-1", 8, new Dictionary<string, object?>()),
        };
        var time = new ManualTimeProvider();
        var notifications = new List<TableNotification>();
        var coordinator = NewCoordinator(gateway, notifications.Add, time);
        using var query = JsonDocument.Parse("""{"groups":[{"field":"status"}],"limit":100}""");
        Task<TablePage> result = coordinator.RequestQueryAsync("contracts", query.RootElement, CancellationToken.None);
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));

        await Assert.ThrowsAsync<InvalidOperationException>(() => result.WaitAsync(TimeSpan.FromSeconds(2)));
        Assert.AreEqual(0, notifications.Count);
    }

    [TestMethod]
    public void RequestQuery_EmitsAuthoritativeDatasetReplacement()
    {
        var gateway = new FakeTableRpcGateway();
        gateway.QueryWindowResults["contracts"] = SamplePage("contracts", 1, "server");
        TableNotification? captured = null;
        var time = new ManualTimeProvider();
        var coordinator = NewCoordinator(gateway, notification => captured = notification, time);

        using var query = JsonDocument.Parse(
            """{"filters":[{"field":"payload","operator":"contains","value":"8"}],"sorts":[],"offset":0,"limit":100}""");
        coordinator.RequestQuery("contracts", query.RootElement);
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));

        Assert.IsNotNull(captured);
        Assert.AreEqual(
            "table.datasetReady",
            captured!.Type,
            "a completed remote query must replace, not append to, the renderer dataset");
        Assert.AreEqual(1, captured.Page?.TotalRows);
    }

    [TestMethod]
    public void RequestQuery_LoadsOnlyOneBoundedWindow_ForLargeFilteredDataset()
    {
        var gateway = new FakeTableRpcGateway();
        var notifications = new List<TableNotification>();
        var time = new ManualTimeProvider();
        var coordinator = NewCoordinator(gateway, notifications.Add, time);
        var allRows = Enumerable.Range(1, 1_201)
            .Select(id => new Dictionary<string, object?> { ["rowKey"] = id })
            .ToArray();
        gateway.QueryWindowResults["contracts"] = new TablePage(
            Table: "contracts",
            Columns: new[] { new ColumnSchema("id", "id", "integer", false, false) },
            Rows: allRows.Take(500).ToArray(),
            Offset: 0,
            Limit: 500,
            TotalRows: 5_000,
            Mode: "remote",
            FilteredRows: allRows.Length,
            QuerySnapshot: new QuerySnapshot(
                "snapshot", "digest", "db-identity", "contracts", "schema-1", 7,
                new Dictionary<string, object?>()));

        coordinator.RequestQuery("contracts", Query(limit: 500));
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));

        Assert.AreEqual(1, gateway.QueryWindowCalls.Count);
        Assert.AreEqual(1, notifications.Count);
        Assert.AreEqual("table.datasetReady", notifications[0].Type);
        Assert.AreEqual(500, notifications[0].Page?.Rows.Count);
        Assert.AreEqual("remote", notifications[0].Page?.Mode);
    }

    [TestMethod]
    public async Task RequestNextWindow_SupersededReadCannotBlockOrReleaseTheNextQuery()
    {
        var first = new TaskCompletionSource<TablePage>(TaskCreationOptions.RunContinuationsAsynchronously);
        var current = new TaskCompletionSource<TablePage>(TaskCreationOptions.RunContinuationsAsynchronously);
        var gateway = new FakeTableRpcGateway
        {
            CursorFetchOverride = (cursor, _) => cursor == "all" ? first.Task : current.Task,
        };
        var time = new ManualTimeProvider();
        var coordinator = NewCoordinator(gateway, timeProvider: time);
        var page = SamplePage("contracts", 501);
        gateway.CursorOpenResults["contracts"] = page;
        using var query = JsonDocument.Parse("""{"limit":500}""");
        using var filtered = JsonDocument.Parse("""{"keyword":"租赁","limit":500}""");

        var opened = coordinator.RequestQueryAsync("contracts", query.RootElement, CancellationToken.None);
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        await opened.WaitAsync(TimeSpan.FromSeconds(2));
        var oldRead = coordinator.RequestNextWindowAsync("all", CancellationToken.None);
        var replacement = coordinator.RequestQueryAsync("contracts", filtered.RootElement, CancellationToken.None);
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        await replacement.WaitAsync(TimeSpan.FromSeconds(2));
        var newRead = coordinator.RequestNextWindowAsync("matching", CancellationToken.None);
        first.SetResult(page);
        await Assert.ThrowsAsync<OperationCanceledException>(() => oldRead.WaitAsync(TimeSpan.FromSeconds(2)));
        var repeated = coordinator.RequestNextWindowAsync("matching", CancellationToken.None);
        current.SetResult(page);

        Assert.AreSame(page, await newRead.WaitAsync(TimeSpan.FromSeconds(2)));
        Assert.IsNull(await repeated.WaitAsync(TimeSpan.FromSeconds(2)));
        CollectionAssert.AreEqual(new[] { "all", "matching" }, gateway.CursorFetchCalls);
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task RequestNextWindow_ReadDuringDebounceCannotBlockOrReleaseTheNewWindow(bool fails)
    {
        var old = new TaskCompletionSource<TablePage>(TaskCreationOptions.RunContinuationsAsynchronously);
        var current = new TaskCompletionSource<TablePage>(TaskCreationOptions.RunContinuationsAsynchronously);
        var gateway = new FakeTableRpcGateway
        {
            CursorFetchOverride = (cursor, _) => cursor == "all" ? old.Task : current.Task,
        };
        var time = new ManualTimeProvider();
        var coordinator = NewCoordinator(gateway, timeProvider: time);
        var debounce = TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs);
        gateway.CursorOpenResults["contracts"] = SamplePage("contracts", 2) with { NextCursor = "all", HasMore = true };
        var opened = coordinator.RequestQueryAsync("contracts", Query(), CancellationToken.None);
        time.Advance(debounce);
        var firstPage = await opened.WaitAsync(TimeSpan.FromSeconds(2));

        using var filtered = JsonDocument.Parse("""{"keyword":"租赁","limit":100}""");
        gateway.CursorOpenResults["contracts"] = firstPage with { NextCursor = "matching" };
        var replacement = coordinator.RequestQueryAsync("contracts", filtered.RootElement, CancellationToken.None);
        var oldRead = coordinator.RequestNextWindowAsync(firstPage.NextCursor!, CancellationToken.None, notifyRecovery: true);
        time.Advance(debounce);
        var nextPage = await replacement.WaitAsync(TimeSpan.FromSeconds(2));
        var newRead = coordinator.RequestNextWindowAsync(nextPage.NextCursor!, CancellationToken.None, notifyRecovery: true);
        CollectionAssert.AreEqual(new[] { "all", "matching" }, gateway.CursorFetchCalls);

        if (fails) old.SetException(new InvalidOperationException("retired cursor failed"));
        else old.SetResult(firstPage);
        var canceled = await Assert.ThrowsAsync<OperationCanceledException>(
            () => oldRead.WaitAsync(TimeSpan.FromSeconds(2)));
        Assert.IsTrue(canceled.CancellationToken.IsCancellationRequested);
        var repeated = coordinator.RequestNextWindowAsync(nextPage.NextCursor!, CancellationToken.None);
        var result = SamplePage("contracts", 1);
        current.SetResult(result);

        Assert.AreSame(result, await newRead.WaitAsync(TimeSpan.FromSeconds(2)));
        Assert.IsNull(await repeated.WaitAsync(TimeSpan.FromSeconds(2)));
        CollectionAssert.AreEqual(new[] { "all", "matching" }, gateway.CursorFetchCalls);
    }

    [TestMethod]
    public async Task RequestNextWindow_FailedReplacementKeepsTheVisibleWindowInFlight()
    {
        var pending = new TaskCompletionSource<TablePage>(TaskCreationOptions.RunContinuationsAsynchronously);
        var gateway = new FakeTableRpcGateway { CursorFetchOverride = (_, _) => pending.Task };
        var time = new ManualTimeProvider();
        var coordinator = NewCoordinator(gateway, timeProvider: time);
        var debounce = TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs);
        gateway.CursorOpenResults["contracts"] = SamplePage("contracts", 1) with { NextCursor = "all", HasMore = true };
        var opened = coordinator.RequestQueryAsync("contracts", Query(), CancellationToken.None);
        time.Advance(debounce);
        var firstPage = await opened.WaitAsync(TimeSpan.FromSeconds(2));

        gateway.CursorOpenOverride = (_, _, _) => Task.FromException<TablePage>(
            new InvalidOperationException("replacement failed"));
        var replacement = coordinator.RequestQueryAsync("contracts", Query(limit: 500), CancellationToken.None);
        var visible = coordinator.RequestNextWindowAsync(firstPage.NextCursor!, CancellationToken.None);
        time.Advance(debounce);
        await Assert.ThrowsAsync<InvalidOperationException>(() => replacement.WaitAsync(TimeSpan.FromSeconds(2)));
        var repeated = coordinator.RequestNextWindowAsync(firstPage.NextCursor!, CancellationToken.None);
        var result = SamplePage("contracts", 1);
        pending.SetResult(result);

        Assert.AreSame(result, await visible.WaitAsync(TimeSpan.FromSeconds(2)));
        Assert.IsNull(await repeated.WaitAsync(TimeSpan.FromSeconds(2)));
        CollectionAssert.AreEqual(new[] { "all" }, gateway.CursorFetchCalls);
    }

    [TestMethod]
    public async Task RequestNextWindow_ReplacementStopsPendingRecoveryOfTheOldCursor()
    {
        var gateway = new FakeTableRpcGateway
        {
            CursorFetchOverride = (_, _) => Task.FromException<TablePage>(
                new BackendUnavailableException("retired cursor unavailable")),
        };
        var time = new ManualTimeProvider();
        var notifications = new List<TableNotification>();
        var coordinator = NewCoordinator(gateway, notifications.Add, time);
        var debounce = TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs);
        gateway.CursorOpenResults["contracts"] = SamplePage("contracts", 1) with { NextCursor = "all", HasMore = true };
        coordinator.RequestQuery("contracts", Query());
        time.Advance(debounce);

        coordinator.RequestQuery("contracts", Query(limit: 500));
        time.Advance(TimeSpan.FromMilliseconds(1)); // The replacement will publish before the retry.
        var oldRead = coordinator.RequestNextWindowAsync("all", CancellationToken.None, notifyRecovery: true);
        time.Advance(debounce);
        await Assert.ThrowsAsync<OperationCanceledException>(() => oldRead.WaitAsync(TimeSpan.FromSeconds(2)));

        CollectionAssert.AreEqual(new[] { "all" }, gateway.CursorFetchCalls);
        CollectionAssert.AreEqual(
            new[] { "table.datasetReady", "table.datasetReady" },
            notifications.Select(notification => notification.Type).ToArray());
    }

    [TestMethod]
    public void RequestNextWindow_FetchesOpaqueCursorAndEmitsBoundedWindow()
    {
        var gateway = new FakeTableRpcGateway();
        var notifications = new List<TableNotification>();
        var time = new ManualTimeProvider();
        var coordinator = NewCoordinator(gateway, notifications.Add, time);
        var snapshot = new QuerySnapshot(
            "snapshot", "digest", "db-identity", "contracts", "schema-1", 7,
            new Dictionary<string, object?>());
        gateway.QueryWindowResults["contracts"] = new TablePage(
            "contracts", Array.Empty<ColumnSchema>(),
            new[] { new Dictionary<string, object?> { ["rowKey"] = 1 } },
            0, 1, 50_000, "remote", 50_000, snapshot,
            NextCursor: "opaque-2", HasMore: true);
        gateway.CursorPageResults["opaque-2"] = new TablePage(
            "contracts", Array.Empty<ColumnSchema>(),
            new[] { new Dictionary<string, object?> { ["rowKey"] = 2 } },
            0, 1, 50_000, "remote", 50_000, snapshot,
            NextCursor: null, HasMore: false);
        using var query = JsonDocument.Parse("""{"filters":[],"sorts":[],"limit":500}""");

        coordinator.RequestQuery("contracts", query.RootElement);
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        coordinator.RequestNextWindow("opaque-2");


        CollectionAssert.AreEqual(new[] { "opaque-2" }, gateway.CursorFetchCalls);
        Assert.AreEqual(2, notifications.Count);
        Assert.AreEqual("table.datasetReady", notifications[0].Type);
        Assert.AreEqual("table.windowLoaded", notifications[1].Type);
        Assert.AreEqual(2, notifications[1].Page?.Rows[0]["rowKey"]);
    }

    [TestMethod]
    public void RequestQuery_RejectsGroupedPagesWhenBothRevisionsAreMissing()
    {
        var gateway = new FakeTableRpcGateway();
        var notifications = new List<TableNotification>();
        var time = new ManualTimeProvider();
        var coordinator = NewCoordinator(gateway, notifications.Add, time);
        gateway.CursorOpenResults["contracts"] = SamplePage("contracts", 1);
        gateway.QueryWindowResults["contracts"] = SamplePage("contracts", 1) with
        {
            GroupRows = new[] { new GroupRow(new object?[] { "open" }, 1, Array.Empty<object?>()) },
        };
        using var query = JsonDocument.Parse("""{"groups":[{"field":"status"}],"limit":100}""");

        coordinator.RequestQuery("contracts", query.RootElement);
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));

        Assert.AreEqual(1, notifications.Count);
        Assert.AreEqual("operation.failed", notifications[0].Type);
        Assert.IsNull(notifications[0].Page);
    }

    [TestMethod]
    public void RequestQuery_RejectsGroupedPagesFromDifferentRevisions()
    {
        var gateway = new FakeTableRpcGateway();
        var notifications = new List<TableNotification>();
        var time = new ManualTimeProvider();
        var coordinator = NewCoordinator(gateway, notifications.Add, time);
        gateway.CursorOpenResults["contracts"] = SamplePage("contracts", 1) with
        {
            QuerySnapshot = new QuerySnapshot(
                "cursor", "digest", "db-identity", "contracts", "schema-1", 7,
                new Dictionary<string, object?>()),
        };
        gateway.QueryWindowResults["contracts"] = SamplePage("contracts", 1) with
        {
            QuerySnapshot = new QuerySnapshot(
                "groups", "digest", "db-identity", "contracts", "schema-1", 8,
                new Dictionary<string, object?>()),
            GroupRows = new[] { new GroupRow(new object?[] { "open" }, 1, Array.Empty<object?>()) },
        };
        using var query = JsonDocument.Parse("""{"groups":[{"field":"status"}],"limit":100}""");

        coordinator.RequestQuery("contracts", query.RootElement);
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));

        Assert.AreEqual(1, notifications.Count);
        Assert.AreEqual("operation.failed", notifications[0].Type);
        Assert.IsNull(notifications[0].Page);
    }

    [TestMethod]
    public async Task RequestQuery_Cancels_SupersededRead()
    {
        var firstStarted = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var firstCancelled = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var firstResponse = new TaskCompletionSource<TablePage>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var currentCompleted = new TaskCompletionSource<TableNotification>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var current = SamplePage("contracts", 2);
        int reads = 0;
        var gateway = new FakeTableRpcGateway
        {
            CursorOpenOverride = async (_, _, token) =>
            {
                if (++reads != 1) return current;
                firstStarted.SetResult();
                try
                {
                    return await firstResponse.Task.WaitAsync(token);
                }
                catch (OperationCanceledException) when (token.IsCancellationRequested)
                {
                    firstCancelled.SetResult();
                    throw;
                }
            },
        };
        var time = new ManualTimeProvider();
        var notifications = new List<TableNotification>();
        var coordinator = NewCoordinator(gateway, notification =>
        {
            notifications.Add(notification);
            currentCompleted.TrySetResult(notification);
        }, time);

        coordinator.RequestQuery("contracts", Query());
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        await firstStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));

        coordinator.RequestQuery("contracts", Query());
        await firstCancelled.Task.WaitAsync(TimeSpan.FromSeconds(2));
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));
        TableNotification completed = await currentCompleted.Task.WaitAsync(TimeSpan.FromSeconds(2));

        Assert.AreEqual(2, gateway.QueryWindowCalls.Count);
        Assert.AreEqual(1, notifications.Count);
        Assert.AreEqual("table.datasetReady", completed.Type);
        Assert.AreSame(current, completed.Page);
    }

    [TestMethod]
    public async Task ReconcileSelection_Produces_Snapshot_After_Load()
    {
        var gateway = new FakeTableRpcGateway();
        var coordinator = NewCoordinator(gateway);
        SelectionSnapshot? produced = null;
        coordinator.SelectionSnapshotChanged += s => produced = s;

        var snap = new QuerySnapshot(
            "snap-1", "digest-1", "db-identity", "contracts", "rev-1", 42,
            new Dictionary<string, object?>());
        coordinator.ReconcileSelection(snap, new object[] { 1, 2, 3 });

        Assert.IsNotNull(produced);
        CollectionAssert.AreEqual(
            new object[] { 1, 2, 3 },
            (System.Collections.ICollection)produced!.RowKeys.ToList());
        Assert.AreEqual(42, produced.DataRevision);
    }

    [TestMethod]
    public void InvalidateSelection_Emits_Null_Snapshot()
    {
        var gateway = new FakeTableRpcGateway();
        var coordinator = NewCoordinator(gateway);
        SelectionSnapshot? produced = new SelectionSnapshot(
            new QuerySnapshot("s", "d", "db", "t", "r", 1,
                new Dictionary<string, object?>()),
            1, Array.Empty<object>());
        coordinator.SelectionSnapshotChanged += s => produced = s;

        coordinator.InvalidateSelection();

        Assert.IsNull(produced);
    }

    [TestMethod]
    public void ResetForTableChange_InvalidatesSelection()
    {
        var gateway = new FakeTableRpcGateway();
        var coordinator = NewCoordinator(gateway);
        SelectionSnapshot? produced = new SelectionSnapshot(
            new QuerySnapshot("s", "d", "db", "t", "r", 1,
                new Dictionary<string, object?>()),
            1, Array.Empty<object>());
        coordinator.SelectionSnapshotChanged += s => produced = s;

        // Reconcile a selection, then switch tables.
        var snap = new QuerySnapshot(
            "snap-1", "digest-1", "db-identity", "contracts", "rev-1", 42,
            new Dictionary<string, object?>());
        coordinator.ReconcileSelection(snap, new object[] { 1 });
        Assert.IsNotNull(produced);

        coordinator.ResetForTableChange();

        Assert.IsNull(produced, "selection must be invalidated on table switch");
    }

    [TestMethod]
    public void RequestQuery_DropsStaleResponse_WhenGenerationAdvances()
    {
        var gateway = new FakeTableRpcGateway();
        var firstResponse = new TaskCompletionSource<TablePage>();
        int requestCount = 0;
        gateway.CursorOpenOverride = (_, _, _) =>
            ++requestCount == 1
                ? firstResponse.Task
                : Task.FromResult(SamplePage("contracts", 2));
        var notifications = new List<TableNotification>();
        var time = new ManualTimeProvider();
        var coordinator = NewCoordinator(
            gateway,
            notifications.Add,
            timeProvider: time);

        coordinator.RequestQuery("contracts", Query());
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));

        Assert.AreEqual(1, gateway.QueryWindowCalls.Count);
        Assert.AreEqual(0, notifications.Count);

        coordinator.RequestQuery("contracts", Query());
        time.Advance(TimeSpan.FromMilliseconds(GridStateCoordinator.QueryDebounceMs));

        Assert.AreEqual(2, gateway.QueryWindowCalls.Count);
        Assert.AreEqual(1, notifications.Count);
        Assert.AreEqual(2, notifications[0].Page?.TotalRows);

        firstResponse.SetResult(SamplePage("contracts", 1));

        Assert.AreEqual(1, notifications.Count,
            "a response from the superseded generation must not be emitted");
    }
}
