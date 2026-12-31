using System.Diagnostics;
using System.Text.Json;
using VibeTable.Contracts;
using VibeTable.Infrastructure.Diagnostics;
using VibeTable.Infrastructure.Rpc;

namespace VibeTable.Desktop.Services;

/// <summary>
/// Owns the renderer-authored table command lifecycle behind one closed
/// interface. The workspace dispatcher only selects this module; it does not
/// interpret row, paste, history, or schema payloads.
/// </summary>
public sealed class WorkspaceTableRequestController
{
    private static readonly TimeSpan RecoveryReadPollInterval =
        TimeSpan.FromMilliseconds(25);

    internal TableMutationReadBarrier? MutationReads { get; set; }
    internal GridStateCoordinator? Grid { get; set; }
    private readonly TableWorkspaceService _workspace;
    private readonly WorkspaceSessionEnvelopeFilter? _sessionEnvelopeFilter;
    private readonly IDatabasePicker _picker;
    private readonly IWebReplySink _reply;
    private readonly Func<IProductDataRpcGateway?> _productGateway;
    private readonly TimeSpan _readRecoveryTimeout;
    private readonly TimeSpan _schemaLifecycleTimeout;
    private readonly Func<CancellationToken> _sessionToken;
    private readonly PluginProjectContextBindingRegistry _pluginBindings;
    private readonly bool _databaseOpenEnabled;
    private readonly TimeProvider _timeProvider;
    private readonly DatabaseOpenTerminalPublisher _terminals;

    // The table UI has one outstanding create or copy. A newer request replaces
    // this hint. Never use a renderer-supplied table id or a name as proof.
    private volatile CreationCheck? _latestCreation;

    private sealed class CreationCheck(string requestId, WorkspaceWireScope? scope, string name)
    {
        public volatile string? TableId;
        public volatile bool Finished;
        public string Name => name;

        public bool Matches(string id, WorkspaceWireScope? current)
            => id == requestId && current?.WorkspaceId == scope?.WorkspaceId
                && current?.SessionEpoch == scope?.SessionEpoch;
    }

    public WorkspaceTableRequestController(
        TableWorkspaceService workspace,
        IDatabasePicker picker,
        IWebReplySink reply,
        Func<IProductDataRpcGateway?> productGateway,
        TimeSpan? readRecoveryTimeout = null,
        TimeSpan? schemaLifecycleTimeout = null,
        Func<CancellationToken>? sessionToken = null,
        TimeProvider? timeProvider = null,
        PluginProjectContextBindingRegistry? pluginBindings = null,
        WorkspaceSessionEnvelopeFilter? sessionEnvelopeFilter = null)
        : this(
            workspace,
            picker,
            reply,
            productGateway,
            true,
            readRecoveryTimeout,
            schemaLifecycleTimeout,
            sessionToken,
            timeProvider,
            pluginBindings,
            sessionEnvelopeFilter)
    {
    }

    public WorkspaceTableRequestController(
        TableWorkspaceService workspace,
        IDatabasePicker picker,
        IWebReplySink reply,
        Func<IProductDataRpcGateway?> productGateway,
        NoDatabaseOpenRoute noDatabaseOpenRoute,
        TimeSpan? readRecoveryTimeout = null,
        TimeSpan? schemaLifecycleTimeout = null,
        Func<CancellationToken>? sessionToken = null,
        TimeProvider? timeProvider = null,
        PluginProjectContextBindingRegistry? pluginBindings = null,
        WorkspaceSessionEnvelopeFilter? sessionEnvelopeFilter = null)
        : this(
            workspace,
            picker,
            reply,
            productGateway,
            false,
            readRecoveryTimeout,
            schemaLifecycleTimeout,
            sessionToken,
            timeProvider,
            pluginBindings,
            sessionEnvelopeFilter)
    {
        ArgumentNullException.ThrowIfNull(noDatabaseOpenRoute);
    }

    private WorkspaceTableRequestController(
        TableWorkspaceService workspace,
        IDatabasePicker picker,
        IWebReplySink reply,
        Func<IProductDataRpcGateway?> productGateway,
        bool databaseOpenEnabled,
        TimeSpan? readRecoveryTimeout,
        TimeSpan? schemaLifecycleTimeout,
        Func<CancellationToken>? sessionToken,
        TimeProvider? timeProvider,
        PluginProjectContextBindingRegistry? pluginBindings,
        WorkspaceSessionEnvelopeFilter? sessionEnvelopeFilter)
    {
        _workspace = workspace ?? throw new ArgumentNullException(nameof(workspace));
        _sessionEnvelopeFilter = sessionEnvelopeFilter;
        _picker = picker ?? throw new ArgumentNullException(nameof(picker));
        _reply = reply ?? throw new ArgumentNullException(nameof(reply));
        _terminals = new DatabaseOpenTerminalPublisher(
            _reply,
            message => Trace.TraceError(message));
        _productGateway = productGateway
            ?? throw new ArgumentNullException(nameof(productGateway));
        _readRecoveryTimeout = readRecoveryTimeout ?? TimeSpan.FromSeconds(3);
        _schemaLifecycleTimeout = schemaLifecycleTimeout
            ?? SchemaLifecycleBudget.DefaultTimeout;
        if (_schemaLifecycleTimeout <= TimeSpan.Zero)
            throw new ArgumentOutOfRangeException(nameof(schemaLifecycleTimeout));
        _sessionToken = sessionToken ?? (() => CancellationToken.None);
        _pluginBindings = pluginBindings ?? UnavailablePluginBindings.Instance;
        _databaseOpenEnabled = databaseOpenEnabled;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public static bool Handles(string requestType)
        => requestType is
            "database.openRequested" or
            "table.selected" or
            "table.updateCellRequested" or
            "table.insertRowRequested" or
            "table.deleteRowsRequested" or
            "table.previewPasteRequested" or
            "table.applyPasteRequested" or
            "history.queryRequested" or
            "history.previewRestoreRequested" or
            "history.applyRestoreRequested" or
            "tableAdmin.createRequested" or
            "tableAdmin.createFromDocumentsRequested" or
            "tableAdmin.duplicateRequested" or
            "tableAdmin.verifyCreateRequested" or
            "tableAdmin.deleteRequested";

    internal bool HandlesRequest(string requestType)
        => requestType != "database.openRequested"
            ? Handles(requestType)
            : _databaseOpenEnabled;

    public Task DispatchAsync(RoutedWebRequest request)
        => request.Type is ("table.updateCellRequested" or "table.insertRowRequested"
            or "table.deleteRowsRequested" or "table.applyPasteRequested")
            ? DispatchMutationAsync(request) : DispatchCoreAsync(request, _ => { });

    private async Task DispatchMutationAsync(RoutedWebRequest request)
    {
        WorkspaceRequestEpochLease? lease = null;
        if (_sessionEnvelopeFilter is not null && !_sessionEnvelopeFilter.TryCapture(request.Scope, out lease))
        {
            _reply.PostOperationFailed(request.RequestId, "Workspace write belongs to a stale session.", "BAD_WORKSPACE_SCOPE");
            return;
        }
        using (lease)
        {
            if (MutationReads is not null)
                await MutationReads.TrackAsync(request, settled => DispatchCoreAsync(request, settled)).ConfigureAwait(false);
            else await DispatchCoreAsync(request, _ => { }).ConfigureAwait(false);
        }
    }

    private Task DispatchCoreAsync(RoutedWebRequest request, Action<bool> settled)
        => request.Type switch
        {
            "database.openRequested" => OpenDatabaseAsync(request),
            "table.selected" => SelectTableAsync(request),
            "table.updateCellRequested" => UpdateCellAsync(request, settled),
            "table.insertRowRequested" => InsertRowAsync(request, settled),
            "table.deleteRowsRequested" => DeleteRowsAsync(request, settled),
            "table.previewPasteRequested" => PreviewPasteAsync(request),
            "table.applyPasteRequested" => ApplyPasteAsync(request, settled),
            "history.queryRequested" => QueryHistoryAsync(request),
            "history.previewRestoreRequested" => PreviewRestoreAsync(request),
            "history.applyRestoreRequested" => ApplyRestoreAsync(request),
            "tableAdmin.createRequested" or "tableAdmin.createFromDocumentsRequested"
                or "tableAdmin.duplicateRequested" => CreateTableAsync(request),
            "tableAdmin.verifyCreateRequested" => VerifyCreationAsync(request),
            "tableAdmin.deleteRequested" => DeleteTableAsync(request),
            _ => RejectUnknownAsync(request),
        };

    private async Task OpenDatabaseAsync(RoutedWebRequest request)
    {
        if (!_databaseOpenEnabled)
            throw new InvalidOperationException("Database open route is not installed.");
        string openId = GetString(request.Payload, "openId")
            ?? throw new JsonException("database.openRequested requires openId.");
        PluginProjectContextOpenStart start;
        try
        {
            start = _pluginBindings.BeginOpen(openId);
        }
        catch (InvalidOperationException)
        {
            _reply.PostOperationFailed(
                request.RequestId,
                "Database open identity was already used.",
                "DATABASE_OPEN_ID_REUSED",
                request.Type,
                openId);
            return;
        }
        PluginProjectContextBinding? binding = start.Binding;
        CancellationToken openToken = binding?.SessionToken ?? CancellationToken.None;
        try
        {
            _terminals.PostRetiredCancellations(start.RetiredOpenIds, "superseded");
            if (binding is null)
            {
                PostDatabaseOpenCancelled(openId, "project-context-unavailable");
                return;
            }
            string? path = await _picker.PickDatabaseAsync().ConfigureAwait(false);
            if (string.IsNullOrEmpty(path))
            {
                PostDatabaseOpenCancelledIfOwned(binding, "source-selection-cancelled");
                return;
            }
            Func<Func<bool>, bool> emitGate = _pluginBindings.CaptureOpenedEmissionGate(
                binding, _sessionEnvelopeFilter, out WorkspaceRequestEpochLease? observer);
            using var epochObserver = observer;
            using var readLifetime = CancellationTokenSource.CreateLinkedTokenSource(
                binding.SessionToken, observer?.CancellationToken ?? CancellationToken.None);
            openToken = readLifetime.Token;
            if (!emitGate(() => true)) return;
            // The catalog read, the discovery admission commit/rollback, and the
            // opened terminal enqueue run inside one exclusive catalog turn so
            // an older open cannot overwrite a newer catalog snapshot (#509).
            using (TableWorkspaceService.CatalogTurn turn = _workspace.BeginCatalogTurn())
            {
                await turn.EnterAsync(openToken).ConfigureAwait(false);
                DatabaseOpenResult result = await _workspace.PrepareDatabaseOpenAsync(
                    path, openToken, emitGate).ConfigureAwait(false);
                object projection = ProductDatabaseOpenedProjection.Create(
                    result,
                    binding.Context,
                    binding.OpenId);
                bool completed = _pluginBindings.TryComplete(binding, () => emitGate(() =>
                {
                    using DatabaseOpenCommit commit = DatabaseOpenCommit.Begin(
                        _workspace, path, result);
                    commit.Enqueue(() =>
                        _reply.TryPostResponse("database.opened", null, projection, emitGate));
                    return true;
                }));
                if (!completed)
                {
                    PostDatabaseOpenCancelledIfOwned(binding, "project-context-changed");
                }
            }
        }
        catch (OperationCanceledException)
            when (binding is not null && openToken.IsCancellationRequested)
        {
            PostDatabaseOpenCancelledIfOwned(binding, "project-context-changed");
        }
        catch (Exception)
        {
            if (binding is not null && _pluginBindings.TryClaimTerminal(binding))
            {
                _reply.PostOperationFailed(
                    request.RequestId,
                    "Workspace operation failed.",
                    "WORKSPACE_ERROR",
                    request.Type,
                    binding.OpenId);
            }
        }
        finally
        {
            if (binding is not null) _pluginBindings.Release(binding);
        }
    }

    private void PostDatabaseOpenCancelledIfOwned(
        PluginProjectContextBinding binding,
        string reason)
    {
        if (_pluginBindings.TryClaimTerminal(binding))
            PostDatabaseOpenCancelled(binding.OpenId, reason);
    }

    private void PostDatabaseOpenCancelled(string openId, string reason) =>
        _reply.PostNotification("database.openCancelled", new { openId, reason });

    private async Task SelectTableAsync(RoutedWebRequest request)
    {
        string? table = GetString(request.Payload, "table");
        if (string.IsNullOrEmpty(table))
        {
            Reject(
                request,
                "table.selected requires a non-empty 'table' payload field.");
            return;
        }
        WorkspaceRequestEpochLease? epochLease = null;
        if (_sessionEnvelopeFilter is not null
            && !_sessionEnvelopeFilter.TryCapture(request.Scope, out epochLease))
        {
            _reply.PostOperationFailed(
                request.RequestId,
                "Table selection belongs to a stale or invalid workspace session.",
                "BAD_WORKSPACE_SCOPE");
            return;
        }
        using var requestLease = epochLease;
        bool BeginSelection()
        {
            MutationReads?.RetireReads();
            Grid?.BeginTableSelection();
            return true;
        }
        if (_sessionEnvelopeFilter is null) BeginSelection();
        else if (!_sessionEnvelopeFilter.TryUseCurrent(epochLease, BeginSelection)) return;
        CancellationToken windowToken = _sessionToken();
        using var linkedCancellation = epochLease is null ? null
            : CancellationTokenSource.CreateLinkedTokenSource(windowToken, epochLease.CancellationToken);
        CancellationToken sessionToken = linkedCancellation?.Token ?? windowToken;
        string? selectionRequestId = GetString(request.Payload, "selectionRequestId");
        if (string.IsNullOrWhiteSpace(selectionRequestId)) selectionRequestId = null;
        bool waitingForWrites = true;
        try
        {
            if (MutationReads is not null)
                await MutationReads.WaitAsync(request, sessionToken).ConfigureAwait(false);
            waitingForWrites = false;
            await _workspace.SelectTableWithSchemaAsync(table, sessionToken, selectionRequestId)
                .ConfigureAwait(false);
        }
        catch (Exception) when (sessionToken.IsCancellationRequested
            || epochLease?.CancellationToken.IsCancellationRequested == true)
        {
            return;
        }
        catch (OperationCanceledException) when (waitingForWrites)
        {
            // A newer table selection retires this waiting read, not the sent write.
            return;
        }
        catch (TableMutationUnconfirmedException exception)
        {
            _reply.PostOperationFailed(request.RequestId, exception.Message,
                "WRITE_TERMINAL_UNCONFIRMED", request.Type);
        }
        catch (TableSelectionRecoveryExhaustedException)
        {
            TraceFailure(request.Type, "BACKEND_UNAVAILABLE");
            _reply.PostOperationFailed(
                request.RequestId,
                "本地数据服务暂不可用，请稍后重试。",
                "BACKEND_UNAVAILABLE",
                request.Type,
                selectionRequestId);
            return;
        }
    }

    private async Task UpdateCellAsync(RoutedWebRequest request, Action<bool> settled)
    {
        string? table = GetString(request.Payload, "table");
        string? column = GetString(request.Payload, "column");
        string? schemaRevision = GetString(request.Payload, "schemaRevision");
        if (string.IsNullOrEmpty(table)
            || string.IsNullOrEmpty(column)
            || string.IsNullOrEmpty(schemaRevision)
            || !TryGetProperty(request.Payload, "rowKey", out JsonElement rowKey))
        {
            Reject(request, "Invalid update-cell payload.");
            return;
        }
        TryGetProperty(request.Payload, "oldValue", out JsonElement oldValue);
        TryGetProperty(request.Payload, "newValue", out JsonElement newValue);
        string? expectedDigest = GetString(request.Payload, "expectedDigest");
        if (expectedDigest is not null && !IsValidDigest(expectedDigest))
        {
            Reject(request, "Invalid update-cell digest guard.");
            return;
        }
        settled(false);
        await _workspace.UpdateCellAsync(
            table,
            ToObject(rowKey)!,
            column,
            ToObject(oldValue),
            ToObject(newValue),
            schemaRevision,
            expectedDigest,
            request.RequestId, settled).ConfigureAwait(false);
    }

    private async Task InsertRowAsync(RoutedWebRequest request, Action<bool> settled)
    {
        string? table = GetString(request.Payload, "table");
        string? schemaRevision = GetString(request.Payload, "schemaRevision");
        if (string.IsNullOrEmpty(table)
            || string.IsNullOrEmpty(schemaRevision)
            || !TryGetProperty(request.Payload, "values", out JsonElement valuesElement)
            || valuesElement.ValueKind != JsonValueKind.Object)
        {
            Reject(request, "Invalid insert-row payload.");
            return;
        }
        Dictionary<string, object?> values = valuesElement.EnumerateObject()
            .ToDictionary(
                property => property.Name,
                property => ToObject(property.Value));
        settled(false);
        await _workspace.InsertRowAsync(
            table,
            values,
            schemaRevision,
            request.RequestId, settled).ConfigureAwait(false);
    }

    private async Task DeleteRowsAsync(RoutedWebRequest request, Action<bool> settled)
    {
        string? table = GetString(request.Payload, "table");
        string? schemaRevision = GetString(request.Payload, "schemaRevision");
        if (string.IsNullOrEmpty(table)
            || string.IsNullOrEmpty(schemaRevision)
            || !TryGetProperty(request.Payload, "rows", out JsonElement rowsElement)
            || rowsElement.ValueKind != JsonValueKind.Array)
        {
            Reject(request, "Invalid delete-rows payload.");
            return;
        }
        var rows = new List<(object RowKey, string ExpectedDigest)>();
        foreach (JsonElement element in rowsElement.EnumerateArray())
        {
            string? expectedDigest = GetString(element, "expectedDigest");
            if (!TryGetProperty(element, "rowKey", out JsonElement rowKey)
                || string.IsNullOrEmpty(expectedDigest))
            {
                Reject(request, "Invalid delete-row item.");
                return;
            }
            rows.Add((ToObject(rowKey)!, expectedDigest));
        }
        settled(false);
        await _workspace.DeleteRowsAsync(
            table,
            rows,
            schemaRevision,
            request.RequestId, settled).ConfigureAwait(false);
    }

    private async Task PreviewPasteAsync(RoutedWebRequest request)
    {
        string? collection = GetString(request.Payload, "collection");
        string? schemaRevision = GetString(request.Payload, "schemaRevision");
        if (string.IsNullOrEmpty(collection) || string.IsNullOrEmpty(schemaRevision))
        {
            Reject(
                request,
                "table.previewPasteRequested requires 'collection' and 'schemaRevision'.");
            return;
        }
        IReadOnlyDictionary<string, object?>? selection =
            ToObjectDictionary(request.Payload, "selection");
        PasteStartCell? startCell = ReadStartCell(request.Payload);
        IReadOnlyList<IReadOnlyList<PasteCell>>? cells = ReadCells(request.Payload);
        if (selection is null || startCell is null || cells is null)
        {
            Reject(
                request,
                "table.previewPasteRequested requires 'selection', 'startCell' and 'cells'.");
            return;
        }
        try
        {
            PastePlan plan = await _workspace.Gateway.PreviewPasteAsync(
                collection,
                schemaRevision,
                selection,
                startCell,
                cells,
                CancellationToken.None).ConfigureAwait(false);
            _reply.PostResponse("table.pastePreviewReady", request.RequestId, plan);
        }
        catch (Exception exception) when (exception is ProductRpcRequestTooLargeException
            || exception is RpcRemoteException remote && IsProductError(remote, "mutation.body.limit"))
        {
            _reply.PostOperationFailed(request.RequestId, exception.Message, "MESSAGE_TOO_LARGE");
        }
        catch (Exception exception)
        {
            _reply.PostOperationFailed(
                request.RequestId,
                exception.Message,
                "PASTE_PREVIEW_FAILED");
        }
    }

    private async Task ApplyPasteAsync(RoutedWebRequest request, Action<bool> settled)
    {
        string? collection = GetString(request.Payload, "collection");
        string? token = GetString(request.Payload, "token");
        string? idempotencyKey = GetString(request.Payload, "idempotencyKey");
        if (string.IsNullOrEmpty(collection)
            || string.IsNullOrEmpty(token)
            || string.IsNullOrEmpty(idempotencyKey))
        {
            Reject(
                request,
                "table.applyPasteRequested requires 'collection', 'token' and 'idempotencyKey'.");
            return;
        }
        settled(false);
        try
        {
            ApplyPasteResult result = await _workspace.Gateway.ApplyPasteAsync(
                collection,
                token,
                idempotencyKey,
                CancellationToken.None).ConfigureAwait(false);
            settled(result.Outcome != "pending");
            _reply.PostResponse("table.pasteApplied", request.RequestId, result);
        }
        catch (TableMutationRejectedException rejected)
        {
            settled(true);
            TableNotificationPresenter.Post(_reply, new TableNotification("table.editRejected", null,
                new MutationOutcome("applyPaste", false, rejected.Error, null), request.RequestId));
        }
        catch (Exception exception)
        {
            _reply.PostOperationFailed(
                request.RequestId,
                exception.Message,
                "PASTE_APPLY_FAILED");
        }
    }

    private async Task QueryHistoryAsync(RoutedWebRequest request)
    {
        string? collection = GetCollection(request.Payload);
        string scope = GetString(request.Payload, "scope") ?? "table";
        string? itemId = GetScalarString(request.Payload, "itemId");
        string? field = GetString(request.Payload, "field");
        if (string.IsNullOrWhiteSpace(collection)
            || !IsHistoryQueryScope(scope)
            || (scope is "row" or "cell" && string.IsNullOrWhiteSpace(itemId))
            || (scope == "cell" && string.IsNullOrWhiteSpace(field)))
        {
            Reject(request, "history.queryRequested 的表、范围或选择无效。");
            return;
        }

        IReadOnlyList<string>? actions = null;
        if (TryGetProperty(request.Payload, "actions", out _))
        {
            actions = GetStringArray(request.Payload, "actions");
            if (actions is null)
            {
                Reject(
                    request,
                    "history.queryRequested 的 actions 必须是字符串数组。");
                return;
            }
        }
        var parameters = new ReadChangeSetsParams(
            Collection: collection,
            ItemId: itemId,
            Limit: Math.Clamp(GetInt(request.Payload, "limit", 50), 1, 100),
            Offset: Math.Max(0, GetInt(request.Payload, "offset", 0)),
            Scope: scope,
            Field: field,
            Search: GetString(request.Payload, "search"),
            DateFrom: GetString(request.Payload, "dateFrom"),
            DateTo: GetString(request.Payload, "dateTo"),
            ActorId: GetString(request.Payload, "actorId"),
            Actions: actions ?? Array.Empty<string>(),
            RecordId: GetScalarString(request.Payload, "recordId"));
        try
        {
            HistoryPage page = await ReadHistoryWithRecoveryAsync(parameters)
                .ConfigureAwait(false);
            _reply.PostResponse("history.pageLoaded", request.RequestId, page);
        }
        catch (Exception exception)
        {
            PostHistoryFailure(request, exception, "HISTORY_QUERY_FAILED");
        }
    }

    private async Task PreviewRestoreAsync(RoutedWebRequest request)
    {
        string? collection = GetCollection(request.Payload);
        string scope = GetString(request.Payload, "scope") ?? "row";
        string? itemId = GetScalarString(request.Payload, "itemId");
        string? targetRevision = GetString(request.Payload, "targetRevision");
        string? field = GetString(request.Payload, "field");
        if (string.IsNullOrWhiteSpace(collection)
            || !IsRestoreScope(scope)
            || string.IsNullOrWhiteSpace(itemId)
            || string.IsNullOrWhiteSpace(targetRevision)
            || (scope == "cell" && string.IsNullOrWhiteSpace(field)))
        {
            Reject(
                request,
                "history.previewRestoreRequested 的表、范围或目标修订无效。");
            return;
        }
        try
        {
            RestorePreview preview = await _workspace.Gateway.PreviewRestoreAsync(
                new PreviewRestoreParams(
                    collection,
                    itemId,
                    targetRevision,
                    scope,
                    field),
                CancellationToken.None).ConfigureAwait(false);
            _reply.PostResponse(
                "history.restorePreviewReady",
                request.RequestId,
                preview);
        }
        catch (Exception exception)
        {
            PostHistoryFailure(request, exception, "HISTORY_PREVIEW_FAILED");
        }
    }

    private async Task ApplyRestoreAsync(RoutedWebRequest request)
    {
        string? collection = GetCollection(request.Payload);
        string? itemId = GetScalarString(request.Payload, "itemId");
        string? token = GetString(request.Payload, "token");
        if (string.IsNullOrWhiteSpace(collection)
            || string.IsNullOrWhiteSpace(itemId)
            || string.IsNullOrWhiteSpace(token))
        {
            Reject(
                request,
                "history.applyRestoreRequested 缺少表、记录或预览令牌。");
            return;
        }
        try
        {
            RestoreResult result = await _workspace.Gateway.ApplyRestoreAsync(
                new ApplyRestoreParams(collection, itemId, token),
                CancellationToken.None).ConfigureAwait(false);
            _reply.PostResponse("history.restoreApplied", request.RequestId, result);
        }
        catch (Exception exception)
        {
            PostHistoryFailure(request, exception, "HISTORY_APPLY_FAILED");
        }
    }

    private async Task<HistoryPage> ReadHistoryWithRecoveryAsync(
        ReadChangeSetsParams parameters)
    {
        Exception? lastFailure = null;
        long deadline = Stopwatch.GetTimestamp()
            + (long)(_readRecoveryTimeout.TotalSeconds * Stopwatch.Frequency);
        while (true)
        {
            try
            {
                return await _workspace.Gateway.ReadChangeSetsAsync(
                    parameters,
                    CancellationToken.None).ConfigureAwait(false);
            }
            catch (Exception exception)
                when (exception is BackendUnavailableException
                    or ObjectDisposedException)
            {
                lastFailure = exception;
            }
            if (Stopwatch.GetTimestamp() >= deadline)
            {
                throw new BackendUnavailableException(
                    "The history service did not recover before the read deadline.",
                    lastFailure);
            }
            await Task.Delay(RecoveryReadPollInterval).ConfigureAwait(false);
        }
    }

    private static bool IsProductError(RpcRemoteException exception, string code)
    {
        return exception.ErrorData is { ValueKind: JsonValueKind.Object } data
            && data.TryGetProperty("kind", out JsonElement kind)
            && kind.ValueKind == JsonValueKind.String
            && kind.GetString() == "product_data_error"
            && data.TryGetProperty("code", out JsonElement productCode)
            && productCode.ValueKind == JsonValueKind.String
            && productCode.GetString() == code;
    }

    private async Task CreateTableAsync(RoutedWebRequest request)
    {
        bool duplicate = request.Type == "tableAdmin.duplicateRequested";
        bool fromDocuments = request.Type == "tableAdmin.createFromDocumentsRequested";
        if (!RequireTableAdminCorrelation(request, "table.create"))
            return;
        bool hasDocumentSource = TryGetProperty(request.Payload, "documentSource", out JsonElement documentSource);
        if (fromDocuments != hasDocumentSource
            || (fromDocuments && (!HasExactProperties(request.Payload, "displayName", "documentSource")
                || !IsDocumentTableSource(documentSource))))
        {
            Reject(request, "创建原件台账的请求无效。");
            return;
        }
        string? displayName = GetString(request.Payload, "displayName")?.Trim();
        string? sourceTableId = duplicate ? GetString(request.Payload, "collection") : null;
        var copyScope = new Dictionary<string, bool> { ["copyRecords"] = true, ["copyViews"] = true };
        if (duplicate)
        {
            foreach (string name in new[] { "copyRecords", "copyViews" })
            {
                if (!TryGetProperty(request.Payload, name, out JsonElement value)) continue;
                if (value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                {
                    Reject(request, "复制范围必须是勾选状态。");
                    return;
                }
                copyScope[name] = value.GetBoolean();
            }
        }
        if (duplicate && string.IsNullOrWhiteSpace(sourceTableId))
        {
            Reject(request, "缺少待复制的数据表。");
            return;
        }
        if (string.IsNullOrWhiteSpace(displayName)
            || displayName.Length > 128
            || displayName.Any(char.IsControl))
        {
            Reject(request, "创建数据表的请求无效。");
            return;
        }
        WorkspaceRequestEpochLease? lease = CaptureTableAdminEpoch(request);
        if (_sessionEnvelopeFilter is not null && lease is null)
        {
            return;
        }
        using (lease)
        {
            IProductDataRpcGateway? gateway = RequireProductGateway(request);
            if (gateway is null) return;
            CancellationToken lifecycleToken = LinkLifecycleToken(lease, out IDisposable linked);
            using (linked)
            {
                Func<Func<bool>, bool>? emitGate = CaptureEpochEmitGate(lease);
                var check = fromDocuments ? null : new CreationCheck(request.RequestId!, request.Scope, displayName);
                if (check is not null) _latestCreation = check;
                bool appliedReply = false;
                try
                {
                    using var budget = SchemaLifecycleBudget.Begin(
                        _schemaLifecycleTimeout,
                        lifecycleToken,
                        _timeProvider);
                    string operationId = "table-create-" + Guid.NewGuid().ToString("N");
                    var intent = new Dictionary<string, object>
                    {
                        ["displayName"] = displayName,
                        ["operationId"] = operationId,
                        ["actor"] = new { id = "desktop-host", kind = "host" },
                    };
                    if (duplicate)
                    {
                        intent["sourceTableId"] = sourceTableId!;
                        foreach (var item in copyScope) intent[item.Key] = item.Value;
                    }
                    if (fromDocuments) intent["documentSource"] = documentSource;
                    JsonElement applied = await budget.RunAsync(
                        SchemaLifecycleStage.Apply,
                        token => gateway.CreateTableAsync(
                            JsonSerializer.SerializeToElement(intent),
                            token)).ConfigureAwait(false);
                    appliedReply = true;
                    string? tableId = GetString(applied, "tableId");
                    if (string.IsNullOrWhiteSpace(tableId)
                        || tableId == sourceTableId
                        || GetString(applied, "displayName") != displayName
                        || GetString(applied, "operationId") != operationId)
                    {
                        throw new InvalidOperationException("SchemaCore create returned an invalid receipt.");
                    }
                    if (check is not null) check.TableId = tableId;
                    // #509: the catalog refresh read, the cache commit, and the
                    // response/broadcast enqueue share one exclusive catalog
                    // turn, serialized against every other catalog lifecycle.
                    using TableWorkspaceService.CatalogTurn turn = _workspace.BeginCatalogTurn();
                    TableSummary summary = await ReadCreationCatalogAsync(budget, turn).ConfigureAwait(false);
                    if (!ConfirmsCreation(summary, tableId, displayName))
                        throw new InvalidOperationException("The refreshed catalog does not confirm the created table.");
                    PublishCollectionList(
                        request.RequestId,
                        summary,
                        createdTableId: tableId,
                        emitGate: emitGate);
                }
                catch (RpcRemoteException exception) when (!appliedReply && IsProductError(exception, "schema.table.duplicate_unsupported"))
                {
                    PostGuardedLifecycleFailure(
                        request,
                        "当前复制范围包含暂不支持的内容，未创建副本。含附件或自动编号的表可取消“复制记录”；查找引用、跨表双向关联、集合公式及记录的文件文档关联暂不支持复制。",
                        "TABLE_DUPLICATE_UNSUPPORTED",
                        emitGate);
                }
                catch (RpcRemoteException exception) when (!appliedReply && IsProductError(exception, "schema.table.document_source_changed"))
                {
                    PostGuardedLifecycleFailure(
                        request,
                        "所选原件或版本已变化，请重新确认后再创建台账。",
                        "TABLE_DOCUMENT_SOURCE_CHANGED",
                        emitGate);
                }
                catch (RpcRemoteException exception) when (!appliedReply && IsProductError(exception, "schema.table.document_pin_unavailable"))
                {
                    PostGuardedLifecycleFailure(
                        request,
                        "所选原件版本当前无法保留，请核对后重试。",
                        "TABLE_DOCUMENT_PIN_UNAVAILABLE",
                        emitGate);
                }
                catch (RpcRemoteException exception) when (!appliedReply && IsProductError(exception, "schema.table.display_name_duplicate"))
                {
                    TraceFailure("table.create", "TABLE_NAME_DUPLICATE");
                    PostGuardedLifecycleFailure(
                        request,
                        "同一工作区内已存在同名数据表，请修改名称后重试。",
                        "TABLE_NAME_DUPLICATE",
                        emitGate);
                }
                catch (SchemaLifecycleTimeoutException)
                {
                    TraceFailure("table.create", "SCHEMA_LIFECYCLE_TIMEOUT");
                    PostGuardedLifecycleFailure(
                        request,
                        "数据表操作超时，完成状态尚未确认。",
                        "SCHEMA_LIFECYCLE_TIMEOUT",
                        emitGate);
                }
                catch (OperationCanceledException) when (lifecycleToken.IsCancellationRequested)
                {
                    TraceFailure("table.create", "SCHEMA_LIFECYCLE_CANCELLED");
                    PostGuardedLifecycleFailure(
                        request,
                        "工作区已关闭，数据表操作已取消。",
                        "SCHEMA_LIFECYCLE_CANCELLED",
                        emitGate);
                }
                catch (Exception)
                {
                    string code = !fromDocuments && appliedReply ? "TABLE_CREATE_UNCONFIRMED" : "SCHEMA_APPLY_FAILED";
                    TraceFailure("table.create", code);
                    PostGuardedLifecycleFailure(
                        request,
                        fromDocuments ? "创建数据表失败。" : "尚未确认建表结果，请先核实，避免重复创建。",
                        code,
                        emitGate);
                }
                finally
                {
                    if (check is not null) check.Finished = true;
                }
            }
        }
    }

    private static bool IsDocumentTableSource(JsonElement source)
    {
        if (!HasExactProperties(source, "language", "items")
            || GetString(source, "language") is not ("zh-CN" or "en-US")
            || !source.TryGetProperty("items", out JsonElement items)
            || items.ValueKind != JsonValueKind.Array
            || items.GetArrayLength() is < 1 or > 100)
        {
            return false;
        }
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (JsonElement item in items.EnumerateArray())
        {
            if (!HasExactProperties(item, "documentId", "expectedRevisionId", "expectedPath", "versionLabel")
                || GetString(item, "documentId") is not { } documentId
                || !IsCanonicalUuid(documentId)
                || !seen.Add(documentId)
                || !IsCanonicalUuid(GetString(item, "expectedRevisionId"))
                || GetString(item, "expectedPath") is null
                || GetString(item, "versionLabel") is null)
            {
                return false;
            }
        }
        return true;
    }

    private static bool ConfirmsCreation(TableSummary summary, string tableId, string displayName)
        => summary.Tables.Contains(tableId, StringComparer.Ordinal)
            && summary.DisplayNames.TryGetValue(tableId, out string? catalogName)
            && catalogName == displayName;

    private async Task<TableSummary> ReadCreationCatalogAsync(
        SchemaLifecycleBudget budget, TableWorkspaceService.CatalogTurn turn)
    {
        await budget.RunAsync(SchemaLifecycleStage.Refresh,
            token => turn.EnterAsync(token)).ConfigureAwait(false);
        TableSummary summary = await budget.RunAsync(SchemaLifecycleStage.Refresh,
            LoadCollectionListAsync).ConfigureAwait(false);
        budget.Complete(SchemaLifecycleStage.Refresh);
        return summary;
    }

    private async Task VerifyCreationAsync(RoutedWebRequest request)
    {
        if (!RequireTableAdminCorrelation(request, "table.verifyCreate")) return;
        string? original = GetString(request.Payload, "createRequestId");
        if (string.IsNullOrWhiteSpace(original) || !HasExactProperties(request.Payload, "createRequestId"))
        {
            Reject(request, "缺少待核实的建表请求。");
            return;
        }
        using WorkspaceRequestEpochLease? lease = CaptureTableAdminEpoch(request);
        if (_sessionEnvelopeFilter is not null && lease is null) return;
        var emitGate = CaptureEpochEmitGate(lease);
        var check = _latestCreation;
        if (check is not null && !check.Matches(original, request.Scope)) check = null;
        if (check is { Finished: false })
        {
            PostGuardedLifecycleFailure(request, "建表仍在处理中，请稍后核实。", "TABLE_CREATE_PENDING", emitGate);
            return;
        }
        CancellationToken token = LinkLifecycleToken(lease, out IDisposable linked);
        using (linked)
        {
            try
            {
                using var budget = SchemaLifecycleBudget.Begin(_schemaLifecycleTimeout, token, _timeProvider);
                using var turn = _workspace.BeginCatalogTurn();
                TableSummary summary = await ReadCreationCatalogAsync(budget, turn).ConfigureAwait(false);
                string? confirmed = check?.TableId is { } id && ConfirmsCreation(summary, id, check.Name)
                    ? id : null;
                PublishCollectionList(request.RequestId, summary, createdTableId: confirmed, emitGate: emitGate);
            }
            catch (Exception)
            {
                TraceFailure("table.verifyCreate", "TABLE_CATALOG_UNAVAILABLE");
                PostGuardedLifecycleFailure(request, "暂时无法读取数据表目录，请稍后核实。",
                    "TABLE_CATALOG_UNAVAILABLE", emitGate);
            }
        }
    }

    private static bool HasExactProperties(JsonElement element, params string[] names)
        => element.ValueKind == JsonValueKind.Object
            && element.EnumerateObject().Count() == names.Length
            && names.All(name => element.TryGetProperty(name, out _));

    private static bool IsCanonicalUuid(string? value)
        => Guid.TryParseExact(value, "D", out Guid id) && value == id.ToString("D");

    private async Task DeleteTableAsync(RoutedWebRequest request)
    {
        if (!RequireTableAdminCorrelation(request, "schema.delete"))
            return;
        string? collection = GetString(request.Payload, "collection");
        if (string.IsNullOrWhiteSpace(collection))
        {
            Reject(request, "缺少表名。");
            return;
        }
        WorkspaceRequestEpochLease? lease = CaptureTableAdminEpoch(request);
        if (_sessionEnvelopeFilter is not null && lease is null)
        {
            return;
        }
        using (lease)
        {
            IProductDataRpcGateway? gateway = RequireProductGateway(request);
            if (gateway is null) return;
            CancellationToken lifecycleToken = LinkLifecycleToken(lease, out IDisposable linked);
            using (linked)
            {
                Func<Func<bool>, bool>? emitGate = CaptureEpochEmitGate(lease);
                try
                {
                    using var budget = SchemaLifecycleBudget.Begin(
                        _schemaLifecycleTimeout,
                        lifecycleToken,
                        _timeProvider);
                    JsonElement schema = await budget.RunAsync(
                        SchemaLifecycleStage.Inspect,
                        token => gateway.GetTableSchemaAsync(
                            JsonSerializer.SerializeToElement(new { tableId = collection }),
                            token)).ConfigureAwait(false);
                    string? revision = GetString(schema, "schemaRevision");
                    if (string.IsNullOrWhiteSpace(revision))
                        throw new InvalidOperationException("结构版本不可用。");
                    await budget.RunAsync(
                        SchemaLifecycleStage.Apply,
                        token => gateway.DeleteSchemaAsync(
                            JsonSerializer.SerializeToElement(new
                            {
                                tableId = collection,
                                expectedRevision = revision,
                            }),
                            token)).ConfigureAwait(false);
                    // #509: delete shares the same exclusive catalog turn for
                    // its refresh read, cache commit, and publications.
                    using TableWorkspaceService.CatalogTurn turn = _workspace.BeginCatalogTurn();
                    await budget.RunAsync(
                        SchemaLifecycleStage.Refresh,
                        token => turn.EnterAsync(token)).ConfigureAwait(false);
                    TableSummary summary = await budget.RunAsync(
                        SchemaLifecycleStage.Refresh,
                        token => LoadCollectionListAsync(token)).ConfigureAwait(false);
                    budget.Complete(SchemaLifecycleStage.Refresh);
                    PublishCollectionList(
                        request.RequestId,
                        summary,
                        deletedTableId: collection,
                        emitGate: emitGate);
                }
                catch (RpcRemoteException exception) when (exception.Code == -32602)
                {
                    PostGuardedLifecycleFailure(request, "删除数据表的请求无效。", "BAD_PAYLOAD", emitGate);
                }
                catch (SchemaLifecycleTimeoutException)
                {
                    TraceFailure("schema.delete", "SCHEMA_LIFECYCLE_TIMEOUT");
                    PostGuardedLifecycleFailure(
                        request,
                        "数据表操作超时，完成状态尚未确认。",
                        "SCHEMA_LIFECYCLE_TIMEOUT",
                        emitGate);
                }
                catch (OperationCanceledException) when (lifecycleToken.IsCancellationRequested)
                {
                    TraceFailure("schema.delete", "SCHEMA_LIFECYCLE_CANCELLED");
                    PostGuardedLifecycleFailure(
                        request,
                        "工作区已关闭，数据表操作已取消。",
                        "SCHEMA_LIFECYCLE_CANCELLED",
                        emitGate);
                }
                catch (Exception)
                {
                    TraceFailure("schema.delete", "SCHEMA_DELETE_FAILED");
                    PostGuardedLifecycleFailure(
                        request,
                        "删除数据表失败。",
                        "SCHEMA_DELETE_FAILED",
                        emitGate);
                }
            }
        }
    }

    /// <summary>
    /// Captures the workspace epoch identity/token for a tableAdmin lifecycle
    /// (#509). The gate wait, read, cache commit, and actual emission all bind
    /// to the captured scope; a stale scope fails closed before any gateway
    /// I/O, mirroring the mutation dispatch contract.
    /// </summary>
    private WorkspaceRequestEpochLease? CaptureTableAdminEpoch(RoutedWebRequest request)
    {
        if (_sessionEnvelopeFilter is null) return null;
        if (_sessionEnvelopeFilter.TryCapture(request.Scope, out WorkspaceRequestEpochLease? lease))
            return lease;
        _reply.PostOperationFailed(
            request.RequestId,
            "Workspace write belongs to a stale session.",
            "BAD_WORKSPACE_SCOPE");
        return null;
    }

    private CancellationToken LinkLifecycleToken(
        WorkspaceRequestEpochLease? lease,
        out IDisposable linked)
    {
        CancellationToken windowToken = _sessionToken();
        if (lease is null)
        {
            linked = null!;
            return windowToken;
        }
        CancellationTokenSource source = CancellationTokenSource.CreateLinkedTokenSource(
            windowToken, lease.CancellationToken);
        linked = source;
        return source.Token;
    }

    private Func<Func<bool>, bool>? CaptureEpochEmitGate(WorkspaceRequestEpochLease? lease)
        => lease is null || _sessionEnvelopeFilter is null
            ? null
            : post => _sessionEnvelopeFilter.TryUseCurrent(lease, post);

    private void PostGuardedLifecycleFailure(
        RoutedWebRequest request,
        string message,
        string code,
        Func<Func<bool>, bool>? emitGate)
        => _reply.TryPostOperationFailed(
            request.RequestId,
            message,
            code,
            request.Type,
            emitGate: emitGate);

    private async Task<TableSummary> LoadCollectionListAsync(
        CancellationToken cancellationToken)
    {
        TableSummary summary = await _workspace.Gateway.ListTablesAsync(
            cancellationToken).ConfigureAwait(false);
        return summary;
    }

    private static bool RequireTableAdminCorrelation(
        RoutedWebRequest request,
        string operation)
    {
        if (!string.IsNullOrWhiteSpace(request.RequestId))
            return true;
        // Without a request identity there is no response channel. Fail closed
        // before payload interpretation or gateway I/O instead of broadcasting
        // an uncorrelated terminal into the notification domain.
        TraceFailure(operation, "TABLE_ADMIN_REQUEST_ID_REQUIRED");
        return false;
    }

    private void PublishCollectionList(
        string? requestId,
        TableSummary summary,
        string? createdTableId = null,
        string? deletedTableId = null,
        Func<Func<bool>, bool>? emitGate = null)
    {
        void Commit()
        {
            // Called with the catalog turn held: the cache commit and both
            // publications cannot be re-ordered against another catalog turn.
            _workspace.UpdateKnownCatalog(summary);
            var broadcast = new
            {
                tables = summary.Tables,
                views = summary.Views,
                displayNames = summary.DisplayNames,
            };
            if (requestId is not null)
            {
                object response = createdTableId is not null
                    ? new
                    {
                        tables = summary.Tables,
                        views = summary.Views,
                        displayNames = summary.DisplayNames,
                        createdTableId,
                    }
                    : deletedTableId is not null
                        ? new
                        {
                            tables = summary.Tables,
                            views = summary.Views,
                            displayNames = summary.DisplayNames,
                            deletedTableId,
                        }
                        : broadcast;
                _reply.TryPostResponse(
                    "database.collectionsChanged",
                    requestId,
                    response,
                    emitGate);
            }
            _reply.TryPostResponse("database.collectionsChanged", null, broadcast, emitGate);
        }
        if (emitGate is null) Commit();
        else emitGate(() => { Commit(); return true; });
    }

    private IProductDataRpcGateway? RequireProductGateway(
        RoutedWebRequest request)
    {
        IProductDataRpcGateway? gateway = _productGateway();
        if (gateway is null)
        {
            _reply.PostOperationFailed(
                request.RequestId,
                "本地数据服务尚未就绪。",
                "BACKEND_UNAVAILABLE");
        }
        return gateway;
    }

    private void PostHistoryFailure(
        RoutedWebRequest request,
        Exception exception,
        string fallbackCode)
    {
        HistoryErrorMapper.Failure failure = HistoryErrorMapper.Map(
            exception,
            fallbackCode);
        TraceFailure("history", failure.Code);
        _reply.PostOperationFailed(request.RequestId, failure.Message, failure.Code);
    }

    private Task RejectUnknownAsync(RoutedWebRequest request)
    {
        _reply.PostOperationFailed(
            request.RequestId,
            "Table request type is not supported.",
            "UNKNOWN_TYPE");
        return Task.CompletedTask;
    }

    private void Reject(
        RoutedWebRequest request,
        string message,
        string code = "BAD_PAYLOAD")
        => _reply.PostOperationFailed(request.RequestId, message, code);

    private static bool IsValidDigest(string digest)
        => digest.Length == 71
            && digest.StartsWith("sha256:", StringComparison.Ordinal)
            && digest[7..].All(character =>
                (character >= '0' && character <= '9')
                || (character >= 'a' && character <= 'f'));

    private static bool IsHistoryQueryScope(string scope)
        => scope is "table" or "row" or "cell" or "archived";

    private static bool IsRestoreScope(string scope)
        => scope is "row" or "cell" or "archived";

    private static string? GetCollection(JsonElement payload)
        => GetString(payload, "table") ?? GetString(payload, "collection");

    private static PasteStartCell? ReadStartCell(JsonElement payload)
    {
        if (!TryGetProperty(payload, "startCell", out JsonElement startCell)
            || startCell.ValueKind != JsonValueKind.Object
            || !TryGetProperty(startCell, "column", out JsonElement column)
            || column.ValueKind != JsonValueKind.String)
        {
            return null;
        }
        object? rowKey = TryGetProperty(startCell, "rowKey", out JsonElement value)
            ? ToObject(value)
            : null;
        return new PasteStartCell(rowKey, column.GetString()!);
    }

    private static IReadOnlyList<IReadOnlyList<PasteCell>>? ReadCells(
        JsonElement payload)
    {
        if (!TryGetProperty(payload, "cells", out JsonElement cells)
            || cells.ValueKind != JsonValueKind.Array)
        {
            return null;
        }
        var rows = new List<IReadOnlyList<PasteCell>>();
        foreach (JsonElement rowElement in cells.EnumerateArray())
        {
            if (rowElement.ValueKind != JsonValueKind.Array)
                return null;
            var row = new List<PasteCell>();
            foreach (JsonElement cell in rowElement.EnumerateArray())
            {
                if (cell.ValueKind != JsonValueKind.Object
                    || !TryGetProperty(cell, "rowIndex", out JsonElement rowIndexValue)
                    || !rowIndexValue.TryGetInt32(out int rowIndex)
                    || !TryGetProperty(cell, "columnIndex", out JsonElement columnIndexValue)
                    || !columnIndexValue.TryGetInt32(out int columnIndex)
                    || !TryGetProperty(cell, "rawValue", out JsonElement rawValue)
                    || rawValue.ValueKind != JsonValueKind.String)
                {
                    return null;
                }
                string? column = GetString(cell, "column");
                object? parsed = TryGetProperty(
                        cell,
                        "parsedValue",
                        out JsonElement parsedValue)
                    && parsedValue.ValueKind != JsonValueKind.Null
                        ? ToObject(parsedValue)
                        : null;
                row.Add(new PasteCell(
                    rowIndex,
                    columnIndex,
                    column,
                    rawValue.GetString()!,
                    parsed));
            }
            rows.Add(row);
        }
        return rows;
    }

    private static IReadOnlyDictionary<string, object?>? ToObjectDictionary(
        JsonElement payload,
        string propertyName)
    {
        if (!TryGetProperty(payload, propertyName, out JsonElement value)
            || value.ValueKind != JsonValueKind.Object)
        {
            return null;
        }
        return value.EnumerateObject().ToDictionary(
            property => property.Name,
            property => ToObject(property.Value),
            StringComparer.Ordinal);
    }

    private static string? GetString(JsonElement payload, string propertyName)
        => payload.ValueKind == JsonValueKind.Object
            && payload.TryGetProperty(propertyName, out JsonElement value)
            && value.ValueKind == JsonValueKind.String
                ? value.GetString()
                : null;

    private static string? GetScalarString(
        JsonElement payload,
        string propertyName)
    {
        if (payload.ValueKind != JsonValueKind.Object
            || !payload.TryGetProperty(propertyName, out JsonElement value))
        {
            return null;
        }
        return value.ValueKind switch
        {
            JsonValueKind.String => value.GetString(),
            JsonValueKind.Number => value.GetRawText(),
            _ => null,
        };
    }

    private static IReadOnlyList<string>? GetStringArray(
        JsonElement payload,
        string propertyName)
    {
        if (!TryGetProperty(payload, propertyName, out JsonElement value)
            || value.ValueKind != JsonValueKind.Array)
        {
            return null;
        }
        var values = new List<string>();
        foreach (JsonElement item in value.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String)
                return null;
            values.Add(item.GetString() ?? string.Empty);
        }
        return values;
    }

    private static int GetInt(
        JsonElement payload,
        string propertyName,
        int defaultValue)
        => payload.ValueKind == JsonValueKind.Object
            && payload.TryGetProperty(propertyName, out JsonElement value)
            && value.ValueKind == JsonValueKind.Number
            && value.TryGetInt32(out int result)
                ? result
                : defaultValue;

    private static bool TryGetProperty(
        JsonElement payload,
        string propertyName,
        out JsonElement value)
    {
        if (payload.ValueKind == JsonValueKind.Object
            && payload.TryGetProperty(propertyName, out value))
        {
            value = value.Clone();
            return true;
        }
        value = default;
        return false;
    }

    private static object ReadNumber(JsonElement value)
    {
        double number = value.GetDouble();
        if (double.IsFinite(number) && JsonElement.DeepEquals(value, JsonSerializer.SerializeToElement(number)))
        {
            return number;
        }
        // Keep the token when converting a cell value to double would alter it.
        return value.Clone();
    }

    private static object? ToObject(JsonElement value)
        => value.ValueKind switch
        {
            JsonValueKind.Undefined or JsonValueKind.Null => null,
            JsonValueKind.String => value.GetString(),
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            JsonValueKind.Number when value.TryGetInt64(out long integer) => integer,
            JsonValueKind.Number => ReadNumber(value),
            JsonValueKind.Object => value.EnumerateObject().ToDictionary(
                property => property.Name,
                property => ToObject(property.Value)),
            JsonValueKind.Array => value.EnumerateArray().Select(ToObject).ToArray(),
            _ => value.Clone(),
        };

    private static void TraceFailure(string operation, string code)
        => Trace.TraceError(DiagnosticEvent.Failure(
            "VibeTable.Desktop.WorkspaceTableRequestController",
            operation,
            code));
}
