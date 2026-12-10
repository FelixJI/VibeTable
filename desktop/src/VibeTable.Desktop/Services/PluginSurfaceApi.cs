using System.Collections.Concurrent;
using System.Net.Http;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using VibeTable.Contracts;

namespace VibeTable.Desktop.Services;

/// <summary>Closed frame API. Installation identity comes from Host, never plugin JSON.</summary>
internal sealed partial class PluginSurfaceApi : IDisposable
{
    internal const string Contract = "vibetable.plugin-api.v1";
    private const int MaxBytes = 1024 * 1024;
    // Host-only attachment.stage base64 envelope; ordinary frame/HTTP requests stay at MaxBytes.
    internal const int AttachmentStageRequestBytes = 2 * MaxBytes;
    private static bool RequiresDestructiveConfirmation(JsonElement plan) =>
        plan.GetProperty("operations").EnumerateArray().Any(op => op.GetProperty("kind").GetString() == "delete");

    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    { UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow };
    // This encoder is only for the Host-to-Go application/json stage body, never HTML or frame output.
    // Keeping base64 '+' literal makes every allowed 1 MiB file fit the existing 2 MiB wire budget.
    private static readonly JsonSerializerOptions AttachmentStageJson = new()
    { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    private readonly PluginSurfaceSessionManager _surfaces;
    private readonly HostPluginTaskRegistry _tasks;
    private readonly Func<ProductSidecarGenerationSnapshot?> _generation;
    private readonly Func<ProductSidecarGenerationSnapshot, Func<bool>, bool>? _subscriptionSource;
    private readonly IWebReplySink _reply;
    private readonly HttpClient _http;
    private readonly Func<PluginSurfaceSession, string, CancellationToken, Task<bool>>? _preparePrint;
    private readonly Action? _showPrint;
    private readonly Func<string, Task>? _releasePrint;
    private readonly Func<ProductSidecarGenerationSnapshot, CancellationToken, Task>? _refreshModelCatalog;
    private readonly Func<JsonElement, CancellationToken, Task<bool>> _confirmModel;
    private readonly ConcurrentDictionary<string, SurfaceState> _states = new(StringComparer.Ordinal);
    private sealed record NativeWrite(PluginProjectContext Context, TaskCompletionSource Completion);
    private readonly ConcurrentDictionary<string, Task> _cleanups = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, NativeWrite> _writes = new(StringComparer.Ordinal);

    internal PluginSurfaceApi(PluginSurfaceSessionManager surfaces, HostPluginTaskRegistry tasks,
        Func<ProductSidecarGenerationSnapshot?> generation,
        IWebReplySink reply,
        HttpMessageHandler? handler = null,
        Func<ProductSidecarGenerationSnapshot, Func<bool>, bool>? subscriptionSource = null,
        Func<PluginSurfaceSession, string, CancellationToken, Task<bool>>? preparePrint = null,
        Action? showPrint = null,
        Func<string, Task>? releasePrint = null,
        Func<HostSessionFileBroker>? files = null, INativeProductFileHost? fileHost = null,
        Func<Func<string?>, Task<string?>>? pickFile = null, Func<PluginDataIoPort>? dataIo = null,
        Func<ProductSidecarGenerationSnapshot, CancellationToken, Task>? refreshModelCatalog = null,
        Func<JsonElement, CancellationToken, Task<bool>>? confirmModel = null,
        Func<WorkspaceDocumentOsAdapter?>? documents = null, PluginServiceVault? serviceVault = null)
    {
        _documents = documents;
        _serviceVault = serviceVault;
        _preparePrint = preparePrint; _showPrint = showPrint; _releasePrint = releasePrint;
        _refreshModelCatalog = refreshModelCatalog;
        _confirmModel = confirmModel ?? NativePluginModelWindow.ConfirmAsync;
        _dataIo = dataIo; _files = files; _fileHost = fileHost; _pickFile = pickFile;
        _surfaces = surfaces; _tasks = tasks; _generation = generation; _reply = reply;
        _subscriptionSource = subscriptionSource;
        _surfaces.Closed += RetireState;
        _http = new HttpClient(handler ?? new SocketsHttpHandler { UseProxy = false, AllowAutoRedirect = false }) { Timeout = Timeout.InfiniteTimeSpan };
        _datasetExpiry = new Timer(_ => { SweepDatasets(); SweepSnapshots(); SweepDocumentDiffs(); }, null, TimeSpan.FromSeconds(30), TimeSpan.FromSeconds(30));
    }

    internal async Task<string> HandleAsync(string frameToken, string source, string raw)
    {
        string? requestId = null;
        bool committing = false;
        bool committed = false;
        bool printOpened = false;
        SurfaceState? state = null;
        ApiRequest? request = null;
        bool admitted = false;
        string? createdCursor = null;
        (string Handle, Dataset Dataset)? replyDataset = null;
        string? createdSnapshot = null;
        string? usedSnapshot = null;
        OwnedDocumentDiff? replyDiff = null;
        PluginServiceHttpExchange? network = null;
        bool networkDone = false;
        long requestStarted = System.Diagnostics.Stopwatch.GetTimestamp();
        try
        {
            if (Encoding.UTF8.GetByteCount(raw) > MaxBytes)
            {
                requestId = ReadOversizeRequestId(raw);
                throw Error("plugin_message_too_large");
            }
            request = JsonSerializer.Deserialize<ApiRequest>(raw, Json) ?? throw Error("plugin_capability_invalid");
            requestId = request.RequestId;
            if (request.Contract != Contract) throw Error("plugin_api_unsupported");
            if (request.SurfaceToken != frameToken || string.IsNullOrWhiteSpace(requestId) || requestId.Length > 128)
                throw Error("plugin_source_denied");
            PluginSurfaceSession surface = CurrentSurface(frameToken, source, out var requestGeneration);
            state = _states.GetOrAdd(frameToken, _ => new SurfaceState(surface));
            if (!_surfaces.IsActive(frameToken)) { RetireState(frameToken); throw Error("plugin_source_denied"); }
            // A surface prepared in background has no active collection until the user
            // opens it. The first request after that promotion adopts the bound identity
            // instead of reporting the expected collection change as stale.
            if (state.Identity.Phase == PluginSurfacePhases.Background && surface.Phase == PluginSurfacePhases.Foreground)
                state.Identity = surface;
            if (state.Identity.Context != surface.Context || state.Identity.InstallationRevision != surface.InstallationRevision
                || state.Identity.InstallationId != surface.InstallationId
                || state.Identity.ActiveCollection != surface.ActiveCollection || state.Identity.ActionId != surface.ActionId
                || state.Identity.Risk != surface.Risk || state.Identity.Entry != surface.Entry
                || state.Identity.Presentation != surface.Presentation) throw Error("plugin_session_stale");
            // Background pre-warming is host-enforced, never a renderer flag: a surface the
            // user has not opened may only observe (reads, subscriptions, handle release).
            // Everything else is refused here, before any capability, dialog or write path runs.
            if (surface.Phase == PluginSurfacePhases.Background && !BackgroundMethods.Contains(request.Method))
                throw Error("plugin_surface_background");
            foreach (var expired in state.Plans.Where(pair => pair.Value.Expires < DateTimeOffset.UtcNow))
                if (state.Plans.TryRemove(expired.Key, out var oldPlan)) { ReleaseImportSource(oldPlan.Source); TrackCleanup(DropAttachmentStagesAsync(surface, oldPlan.Attachments)); }
            foreach (var expired in state.Cursors.Where(pair => pair.Value.Expires < DateTimeOffset.UtcNow)) state.Cursors.TryRemove(expired.Key, out _);
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(state.Lifetime.Token);
            int networkTimeout = request.Method == "network.open" ? DiffLimit(request.Params, "timeoutMs", 30_000, 120_000) : 0;
            if (request.Method == "network.open") deadline.CancelAfter(networkTimeout);
            else if (request.Method is not ("model.configure" or "services.configure" or "network.send" or "network.read" or "network.write"))
                deadline.CancelAfter(request.Method == "documentDiff.open" ? TimeSpan.FromSeconds(45) : (request.Method == "mutation.submit" || request.Method is "transaction.configure" or "transaction.submit" or "file.pickRead" or "file.pickWrite" or "data.import.start" or "data.export.start" or "dataset.export" or "attachments.previewChange" or "output.save") ? TimeSpan.FromMinutes(2) : TimeSpan.FromSeconds(15));
            if (request.Method == "request.cancel")
            {
                var target = ReadHandle(request.Params, "requestId");
                CancelSubscriptionRequest(frameToken, target);
                if (state.Pending.TryGetValue(target, out var active)) { state.Cancelled[target] = true; await active.CancelAsync(); }
                StopNetworkForSurface(state, target);
                // Cancel before scanning: allocation may finish between the Pending lookup and this request.
                // The query checks its token before publishing; an already delivered handle is reclaimed here.
                foreach (var pair in state.Cursors.Where(pair => pair.Value.RequestId == target)) state.Cursors.TryRemove(pair.Key, out _);
                foreach (var pair in state.Datasets.Where(pair => pair.Value.RequestId == target)) RemoveDataset(state, pair.Key);
                foreach (var pair in state.Snapshots.Where(pair => pair.Value.RequestId == target)) state.Snapshots.TryRemove(pair.Key, out _);
                foreach (var diff in state.DocumentDiffs.Values.Where(diff => diff.OpenRequest == target))
                    ReleaseDocumentDiff(state, diff);
                return Reply(requestId, new { cancelRequested = true });
            }
            if (request.Method == "data.io.cancel")
            {
                // Cancel admission stays independent of state.Pending so a full normal
                // budget can always be cancelled, yet it is still bounded: a client that
                // bypasses the SDK cannot park unbounded 15s cancel-ack handlers per surface.
                if (!state.Cancelling.TryAdd(requestId, true)) throw Error("plugin_request_duplicate");
                if (state.Cancelling.Count > 8) { state.Cancelling.TryRemove(requestId, out _); throw Error("plugin_concurrency_limit"); }
                try { await HandleDataIoAsync(surface, state, request.Method, request.Params, deadline.Token); }
                finally { state.Cancelling.TryRemove(requestId, out _); }
                return Reply(requestId, new { cancelRequested = true });
            }
            if (request.Method == "network.close")
            {
                StopNetwork(state, ReadHandle(request.Params, "requestId"), "plugin_cancel_requested");
                return Reply(requestId, new { closed = true });
            }
            if (request.Method == "documentDiff.close")
            {
                ExactFile(request.Params, "sessionId");
                var diff = RequireDocumentDiff(state, DiffId(request.Params, "sessionId"));
                if (!ReleaseDocumentDiff(state, diff)) throw Error("plugin_session_stale");
                return Reply(requestId, new { released = true });
            }
            if (request.Method == "file.release")
            {
                await HandleFileAsync(surface, state, request.Method, request.Params, deadline.Token);
                return Reply(requestId, new { released = true });
            }
            if (request.Method == "output.release")
            {
                await HandleOutputAsync(surface, state, request.Method, request.Params, deadline.Token);
                return Reply(requestId, new { released = true });
            }
            // Like cancellation, releasing a handle must remain possible when normal requests fill the budget.
            if (request.Method == "data.unsubscribe")
            {
                Unsubscribe(surface.SurfaceToken, ReadHandle(request.Params, "subscriptionId"));
                return Reply(requestId, new { unsubscribed = true });
            }
            if (request.Method == "data.releaseCursor")
            {
                state.Cursors.TryRemove(ReadHandle(request.Params, "cursor"), out _);
                return Reply(requestId, new { released = true });
            }
            if (request.Method == "dataset.release")
            {
                RemoveDataset(state, ReadHandle(request.Params, "datasetId"));
                return Reply(requestId, new { released = true });
            }
            if (request.Method == "snapshot.release")
            {
                state.Snapshots.TryRemove(ReadHandle(request.Params, "snapshotId"), out _);
                return Reply(requestId, new { released = true });
            }
            if (!state.Pending.TryAdd(requestId, deadline)) throw Error("plugin_request_duplicate");
            admitted = true;
            if (state.Pending.Count > 8) throw Error("plugin_concurrency_limit");
            if (!state.Seen.TryAdd(requestId, true)) throw Error("plugin_request_duplicate");
            state.Order.Enqueue(requestId);
            while (state.Order.Count > 256 && state.Order.TryDequeue(out var old)) state.Seen.TryRemove(old, out _);
            object? result;
            switch (request.Method)
            {
                case "services.configure":
                case "secrets.set":
                case "secrets.delete":
                    result = await ManageServiceAsync(requestGeneration, surface, state, request.Method, request.Params, deadline.Token);
                    break;
                case "network.open":
                    if (_serviceVault is null) throw Error("plugin_api_unsupported");
                    await AuthorizeServiceAsync(surface, deadline.Token);
                    network = OpenNetwork(requestGeneration, surface, state, requestId, request.Params,
                        networkTimeout, requestStarted, deadline.Token);
                    result = new { requestId = network.Id };
                    break;
                case "network.write":
                case "network.send":
                case "network.read":
                    if (_serviceVault is null) throw Error("plugin_api_unsupported");
                    string networkId = request.Method == "network.write" ? ServiceText(request.Params, "requestId")
                        : ReadHandle(request.Params, "requestId");
                    network = EnterNetwork(requestGeneration, state, networkId);
                    (result, networkDone) = await UseNetworkAsync(requestGeneration, surface, state, network,
                        request.Method, request.Params, deadline.Token);
                    break;
                case "documentDiff.open":
                    (replyDiff, result) = await OpenDocumentDiffAsync(requestGeneration, surface, state, requestId,
                        request.Params, deadline.Token);
                    break;
                case "documentDiff.page":
                case "documentDiff.context":
                    replyDiff = RequireDocumentDiff(state, DiffId(request.Params, "sessionId"));
                    result = await ReadDocumentDiffAsync(surface, replyDiff, request.Method, request.Params, deadline.Token);
                    break;
                case "dataset.open":
                    var openedDataset = await OpenDatasetAsync(requestGeneration, surface, state, requestId, request.Params, deadline.Token);
                    replyDataset = (openedDataset.Handle, openedDataset.Dataset);
                    result = openedDataset.Result;
                    break;
                case "dataset.page":
                case "dataset.summary":
                case "dataset.export":
                    var datasetOwner = ReadDataset(state, request.Method, request.Params);
                    replyDataset = datasetOwner;
                    result = await UseDatasetAsync(requestGeneration, surface, state, request.Method, datasetOwner, request.Params, deadline.Token);
                    if (request.Method == "dataset.export" && result is JsonElement datasetReceipt && datasetReceipt.TryGetProperty("committed", out var savedDataset) && savedDataset.GetBoolean()) committed = true;
                    break;
                case "snapshot.open":
                    (createdSnapshot, result) = await OpenSnapshotAsync(surface, state, requestId, request.Params, deadline.Token);
                    break;
                case "snapshot.page":
                case "snapshot.readBatch":
                    (usedSnapshot, result) = await UseSnapshotAsync(surface, state, request.Method, request.Params, deadline.Token);
                    break;
                case "output.create":
                case "output.write":
                case "output.seal":
                case "output.save":
                case "output.status":
                case "output.previewArchive":
                case "output.reopen":
                    result = await HandleOutputAsync(surface, state, request.Method, request.Params, deadline.Token);
                    if (result is JsonElement outputReceipt && outputReceipt.TryGetProperty("committed", out var outputCommitted) && outputCommitted.ValueKind == JsonValueKind.True) committed = true;
                    break;
                case "output.print":
                    {
                        if (request.Params.ValueKind != JsonValueKind.Object || request.Params.EnumerateObject().Any())
                            throw Error("plugin_capability_invalid");
                        if (surface.Presentation != "application") throw Error("plugin_print_denied");
                        if (_preparePrint is null || _showPrint is null || _releasePrint is null) throw Error("plugin_api_unsupported");
                        var generation = _generation() ?? throw Error("plugin_session_stale");
                        string preparationId = Guid.NewGuid().ToString("N");
                        bool printInvoked = false;
                        try
                        {
                            if (!await _preparePrint(surface, preparationId, deadline.Token)) throw Error("plugin_print_denied");
                            // Preparation is asynchronous; recheck Go installation authority after it, before native output.
                            await CallAsync(surface, "context.read", JsonSerializer.SerializeToElement(new { }), deadline.Token);
                            deadline.Token.ThrowIfCancellationRequested();
                            if (!generation.TryUseCurrent(() => _surfaces.TryUseCurrent(surface, () =>
                            {
                                deadline.Token.ThrowIfCancellationRequested();
                                printInvoked = true;
                                try { _showPrint(); }
                                catch (Exception) { throw Error("plugin_print_failed"); }
                                printOpened = true;
                                return true;
                            }))) throw Error("plugin_session_stale");
                        }
                        finally
                        {
                            // A throwing native call has unknown dialog state; keep its isolated print range.
                            if (!printInvoked) await _releasePrint(preparationId);
                        }
                        result = new { opened = true };
                        break;
                    }
                case "context.read":
                    {
                        JsonElement approved = await CallAsync(surface, request.Method, request.Params, deadline.Token);
                        var context = JsonNode.Parse(approved.GetRawText())!.AsObject();
                        context["locale"] = surface.InvocationContext?.Locale ?? "zh-CN";
                        context["theme"] = surface.InvocationContext?.Theme ?? "light";
                        context["density"] = surface.InvocationContext?.Density ?? "comfortable";
                        context["hostVersion"] = typeof(PluginSurfaceApi).Assembly.GetName().Version?.ToString(3) ?? "unknown";
                        // Authoritative phase for plugins that pre-warm: they re-check it with every context read.
                        context["surfacePhase"] = surface.Phase;
                        result = context;
                        break;
                    }
                case "storage.get":
                case "storage.set":
                case "storage.delete":
                case "data.describe":
                    result = await CallAsync(surface, request.Method, request.Params, deadline.Token);
                    break;
                case "fieldProtection.status":
                    if (request.Params.ValueKind != JsonValueKind.Object || request.Params.EnumerateObject().Any())
                        throw Error("plugin_capability_invalid");
                    result = await CallAsync(surface, request.Method, request.Params, deadline.Token);
                    break;
                case "data.versions":
                    {
                        // Host only checks the closed shape; Go validates limits, duplicates,
                        // prior versions and every grant inside its single transaction.
                        if (request.Params.ValueKind != JsonValueKind.Object) throw Error("plugin_capability_invalid");
                        var keys = request.Params.EnumerateObject().Select(property => property.Name).ToList();
                        if (!keys.Contains("contract") || !keys.Contains("sources")
                            || keys.Any(key => key is not ("contract" or "sources" or "versions"))
                            || keys.Count != keys.Distinct(StringComparer.Ordinal).Count())
                            throw Error("plugin_capability_invalid");
                        result = await CallAsync(surface, request.Method, request.Params, deadline.Token);
                        break;
                    }
                case "model.configure":
                case "model.read":
                case "model.status":
                    result = await HandleModelAsync(surface, request.Method, request.Params, deadline.Token);
                    if (request.Method == "model.configure" && result is JsonElement modelReceipt && modelReceipt.GetProperty("status").GetString() == "completed") committed = true;
                    break;
                case "transaction.configure":
                case "transaction.preview":
                case "transaction.submit":
                case "transaction.status":
                    result = await HandleTransactionAsync(surface, request.Method, request.Params, deadline.Token);
                    if (result is JsonElement transactionReceipt && transactionReceipt.GetProperty("status").GetString() is "applied" or "configured") committed = true;
                    break;
                case "attachments.list":
                case "attachments.read":
                case "attachments.previewChange":
                    result = await HandleAttachmentAsync(surface, state, request.Method, request.Params, deadline.Token);
                    break;
                case "data.import.start":
                case "data.export.start":
                case "data.io.status":
                case "data.io.cancel":
                    result = await HandleDataIoAsync(surface, state, request.Method, request.Params, deadline.Token);
                    break;
                case "file.pickRead":
                case "file.pickWrite":
                case "file.read":
                case "file.write":
                case "file.release":
                    result = await HandleFileAsync(surface, state, request.Method, request.Params, deadline.Token);
                    if (result is JsonElement fileReceipt && fileReceipt.TryGetProperty("committed", out var fileCommitted) && fileCommitted.ValueKind == JsonValueKind.True) committed = true;
                    break;
                case "data.subscribe":
                    result = await SubscribeAsync(surface, state, requestId, request.Params, deadline.Token);
                    break;
                case "data.query":
                    {
                        var parameters = JsonNode.Parse(request.Params.GetRawText()) as JsonObject ?? throw Error("plugin_capability_invalid");
                        string? cursor = parameters["cursor"]?.GetValue<string>();
                        parameters.Remove("cursor");
                        Cursor? prior = null;
                        // The cursor binds the structured query; reordered object properties are still the same query.
                        if (cursor is not null && (!state.Cursors.TryRemove(cursor, out prior) || !JsonNode.DeepEquals(prior.Query, parameters) || prior.Expires < DateTimeOffset.UtcNow)) throw Error("plugin_cursor_invalid");
                        JsonElement page = await CallAsync(surface, request.Method, JsonSerializer.SerializeToElement(parameters), deadline.Token,
                            cursor: prior?.GoCursor, dependencies: prior?.Dependencies);
                        var output = JsonNode.Parse(page.GetRawText())!.AsObject();
                        string? next = output["nextCursor"]?.GetValue<string>();
                        if (!string.IsNullOrEmpty(next))
                        {
                            string handle = Guid.NewGuid().ToString("N");
                            var generation = _generation() ?? throw Error("plugin_session_stale");
                            if (!generation.TryUseCurrent(() => _surfaces.TryUseCurrent(surface, () =>
                            {
                                lock (state.Cursors)
                                {
                                    deadline.Token.ThrowIfCancellationRequested();
                                    if (state.Cursors.Count >= 64) throw Error("plugin_query_limit");
                                    state.Cursors[handle] = new(parameters.DeepClone()!.AsObject(), next, page.GetProperty("dependencies").Clone(), DateTimeOffset.UtcNow.AddMinutes(5), requestId);
                                    createdCursor = handle;
                                }
                                return true;
                            }))) throw Error("plugin_session_stale");
                            output["nextCursor"] = handle;
                        }
                        output.Remove("dependencies");
                        result = output;
                        break;
                    }
                case "mutation.preview":
                    {
                        if (request.Params.GetProperty("operations").EnumerateArray().Any(item => item.GetProperty("kind").GetString() == "setAttachments")) throw Error("plugin_capability_invalid");
                        JsonElement preview = await CallAsync(surface, request.Method, request.Params, deadline.Token);
                        if (state.Plans.Count >= 8) throw Error("plugin_plan_limit");
                        string handle = Guid.NewGuid().ToString("N");
                        if (!_surfaces.TryUseCurrent(surface, () => !state.Lifetime.IsCancellationRequested && state.Plans.Count < 8
                            && state.Plans.TryAdd(handle, new Plan(request.Params.Clone(), preview.GetProperty("affectedCount").GetInt32(), DateTimeOffset.UtcNow.AddMinutes(2))))) throw Error("plugin_plan_limit");
                        result = new { planId = handle, affectedCount = preview.GetProperty("affectedCount").GetInt32() };
                        break;
                    }
                case "mutation.submit":
                    {
                        string handle = ReadHandle(request.Params, "planId");
                        if (!state.Plans.TryRemove(handle, out var plan) || plan.Expires < DateTimeOffset.UtcNow)
                        {
                            // The admission sweep can miss a plan expiring during this request;
                            // once removed here nothing else owns its import source or stages.
                            ReleaseImportSource(plan?.Source);
                            if (plan?.Attachments is not null) TrackCleanup(DropAttachmentStagesAsync(surface, plan.Attachments));
                            throw Error("plugin_plan_stale");
                        }
                        string taskId = $"plugin-task-{Guid.NewGuid():N}";
                        string runId = $"plugin-run-{Guid.NewGuid():N}";
                        HostPluginTaskBinding binding;
                        (CancellationToken Token, PluginEventEnvelope Envelope) task;
                        ProductSidecarGenerationSnapshot auditGeneration;
                        bool registered = false;
                        try
                        {
                            binding = _tasks.CaptureNative() ?? throw Error("plugin_session_stale");
                            if (binding.Context != surface.Context) throw Error("plugin_session_stale");
                            var snapshot = new PluginRuntimeTaskSnapshot(taskId, runId, surface.PluginId, surface.PluginVersion, surface.ActionId, surface.ProjectKey,
                                plan.Payload.GetProperty("collection").GetString(), plan.Count, surface.Risk, "running", false, null, null, null, surface.InstallationRevision, surface.InstallationId, surface.SurfaceToken);
                            auditGeneration = _generation() ?? throw Error("plugin_session_stale");
                            task = _tasks.NativeTask(binding, snapshot, surface.Presentation is "application" or "headless" || plan.Source is not null || plan.Attachments is not null);
                            registered = true;
                            _reply.PostNotification("plugin.task.changed", task.Envelope);
                        }
                        catch (Exception error)
                        {
                            // The plan is already removed from the surface and no business run
                            // started; without the execution finally below nothing else would
                            // release its reserved import source or staged attachments.
                            await SettleImportSourceAsync(surface, plan.Source, "failed");
                            await DropAttachmentStagesAsync(surface, plan.Attachments);
                            if (registered)
                            {
                                // FinishNative converges the admitted task to a terminal state
                                // before its envelope is posted; a failing terminal notification
                                // must not mask the original error or the cleanup above.
                                try
                                {
                                    Finish(taskId, "failed", error: SafeError(error is PluginSurfacePolicyException policy ? policy.Code
                                        : error is SurfaceAuthorityException authority ? authority.Code : "plugin_request_failed"));
                                }
                                catch (Exception notifyError) { System.Diagnostics.Trace.TraceWarning($"Plugin task terminal notification failed: {notifyError}"); }
                            }
                            throw;
                        }
                        using var operation = CancellationTokenSource.CreateLinkedTokenSource(deadline.Token, task.Token);
                        var completion = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                        _writes[runId] = new(binding.Context, completion);
                        bool started = false;
                        string outcome = "failed";
                        string errorCode = "";
                        try
                        {
                            if (plan.Source is { } importSource)
                                await CallAsync(surface, "import.bind", JsonSerializer.SerializeToElement(new
                                { contract = "vibetable.import-plans.v1", token = importSource.Token, attempt = importSource.Attempt, idempotencyPrefix = runId }), operation.Token);
                            await CallAsync(surface, "audit.start", JsonSerializer.SerializeToElement(new { taskId, plan = plan.Payload }, Json), operation.Token, commitId: runId);
                            started = true;
                            if (plan.Archive || RequiresDestructiveConfirmation(plan.Payload))
                            {
                                var confirmation = _tasks.NativeConfirmation(taskId, plan.Payload, plan.Count, plan.Archive ? "确认将产物归档到业务记录" : "删除记录需确认");
                                _reply.PostNotification("plugin.interaction.requested", confirmation.Envelope);
                                if (!await confirmation.Decision.WaitAsync(operation.Token))
                                {
                                    outcome = "rejected";
                                    Finish(taskId, "cancelled");
                                    result = new { status = "rejected", taskId };
                                    break;
                                }
                            }
                            operation.Token.ThrowIfCancellationRequested();
                            CurrentSurface(frameToken, source);
                            await CallAsync(surface, "mutation.preview", plan.Payload, operation.Token);
                            operation.Token.ThrowIfCancellationRequested();
                            committing = true;
                            JsonElement receipt = await CallAsync(surface, "mutation.commit", plan.Payload, operation.Token, commitId: runId);
                            committed = true;
                            outcome = "succeeded";
                            Finish(taskId, "succeeded", new PluginRuntimeResult(PluginContractVersions.Result, "success", $"已保存 {plan.Count} 条修改", [], null, [], null, []));
                            result = new { status = "succeeded", taskId, receipt };
                        }
                        catch (Exception ex)
                        {
                            if (ex is SurfaceAuthorityException { NotCommitted: true }) committing = false;
                            bool timedOut = deadline.IsCancellationRequested && !state.Lifetime.IsCancellationRequested && !state.Cancelled.ContainsKey(requestId);
                            string code = committing ? "plugin_commit_unknown" : ex switch
                            {
                                OperationCanceledException => timedOut ? "plugin_timeout" : "plugin_cancel_requested",
                                PluginSurfacePolicyException policy => policy.Code,
                                SurfaceAuthorityException authorityError => authorityError.Code,
                                _ => "plugin_request_failed",
                            };
                            outcome = committing ? "unknown" : code == "plugin_cancel_requested" ? "cancelled" : "failed";
                            errorCode = code;
                            Finish(taskId, committing ? "aborted" : code == "plugin_cancel_requested" ? "cancelled" : "failed", error: SafeError(code));
                            throw Error(code);
                        }
                        finally
                        {
                            // Success is durably audited in Go's business transaction. Other
                            // outcomes use the original run/generation, even after retirement.
                            if (started && outcome != "succeeded")
                            {
                                using var auditDeadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                                try
                                {
                                    await CallAsync(surface, "audit.finish", JsonSerializer.SerializeToElement(new { outcome, errorCode }, Json), auditDeadline.Token,
                                        commitId: runId, auditGeneration: auditGeneration);
                                }
                                catch (Exception)
                                {
                                    System.Diagnostics.Trace.TraceWarning($"Native plugin terminal audit unavailable for run {runId}; durable started event remains unknown.");
                                }
                            }
                            await SettleImportSourceAsync(surface, plan.Source, outcome);
                            await DropAttachmentStagesAsync(surface, plan.Attachments);
                            _writes.TryRemove(runId, out _);
                            completion.TrySetResult();
                        }
                        break;
                    }
                default: throw Error("plugin_api_unsupported");
            }
            if (!committed && (request.Method == "data.query" || request.Method.StartsWith("snapshot.", StringComparison.Ordinal))) deadline.Token.ThrowIfCancellationRequested();
            if (!committed && !printOpened && replyDataset is null) CurrentSurface(frameToken, source);
            string response = request.Method is "file.read" or "attachments.read"
                ? ReadBlockReply(requestId, result) : Reply(requestId, result);
            if (Encoding.UTF8.GetByteCount(response) > MaxBytes) throw Error("plugin_message_too_large");
            if (!committed && replyDataset is { } owner)
                UseDatasetOwner(requestGeneration, surface, state, owner.Handle, owner.Dataset, deadline.Token);
            if (replyDiff is not null)
            {
                // Recheck the revision pair after the final installation check and reply serialization.
                using var delivery = CancellationTokenSource.CreateLinkedTokenSource(deadline.Token, replyDiff.Closed);
                await replyDiff.Coordinator.AssertSessionCurrentAsync(replyDiff.Binding, replyDiff.Id, delivery.Token);
                UseDocumentDiffOwner(requestGeneration, surface, state, replyDiff, deadline.Token);
            }
            if (network is not null)
                UseServiceOwner(requestGeneration, surface, state, deadline.Token, () =>
                {
                    lock (_networkGate)
                    {
                        CheckExchange(network);
                        if (networkDone) StopNetwork(state, network.Id, "plugin_session_stale");
                    }
                });
            return response;
        }
        catch (Exception ex)
        {
            string? networkStopped = null;
            if (network is not null && state is not null)
            {
                lock (_networkGate)
                {
                    networkStopped = network.StopCode ?? (network.Expired ? "plugin_timeout" : null);
                    StopNetwork(state, network.Id, networkStopped ?? "plugin_session_stale");
                }
            }
            bool diffClosed = replyDiff?.Closed.IsCancellationRequested == true;
            if (state is not null && replyDiff is not null && (request?.Method == "documentDiff.open" ||
                ex is not (ArgumentException or PluginSurfacePolicyException { Code: "plugin_capability_invalid" })))
                ReleaseDocumentDiff(state, replyDiff);
            if (createdCursor is not null) state?.Cursors.TryRemove(createdCursor, out _);
            if (state is not null && replyDataset is { } owner
                && (request?.Method == "dataset.open" || ex is OperationCanceledException
                    or PluginSurfacePolicyException { Code: "plugin_dataset_stale" or "plugin_session_stale" }))
                RemoveDataset(state, owner.Handle);
            if (createdSnapshot is not null) state?.Snapshots.TryRemove(createdSnapshot, out _);
            // A cancellation that landed between the endorsed slice and its delivery ends the
            // existing handle too: a page the plugin never received is not re-served from it.
            if (usedSnapshot is not null && ex is OperationCanceledException) state?.Snapshots.TryRemove(usedSnapshot, out _);
            string code = committing ? "plugin_commit_unknown" : networkStopped ?? ex switch
            {
                PluginSurfacePolicyException policy => policy.Code,
                SurfaceAuthorityException authorityError => authorityError.Code,
                DocumentDiffArtifactUnavailableException => "plugin_session_stale",
                DocumentFileOperationException { Code: "DOCUMENT_SESSION_STALE" } => "plugin_session_stale",
                DocumentFileOperationException => "plugin_request_failed",
                OperationCanceledException when request?.Method.StartsWith("documentDiff.", StringComparison.Ordinal) == true &&
                    (diffClosed || state?.Lifetime.IsCancellationRequested == true) &&
                    state?.Cancelled.ContainsKey(requestId ?? "") != true => "plugin_session_stale",
                OperationCanceledException when state?.Lifetime.IsCancellationRequested == true &&
                    (network is not null || request?.Method is "network.open" or "services.configure" or "secrets.set" or "secrets.delete") => "plugin_session_stale",
                OperationCanceledException when state?.Cancelled.ContainsKey(requestId ?? "") == true => "plugin_cancel_requested",
                OperationCanceledException => "plugin_timeout",
                _ => "plugin_capability_invalid",
            };
            return JsonSerializer.Serialize(new { contract = Contract, requestId, error = new { code, message = "插件请求未完成。" } }, Json);
        }
        finally
        {
            if (network is not null) LeaveNetwork(network);
            if (admitted && requestId is not null) { state?.Pending.TryRemove(requestId, out _); state?.Cancelled.TryRemove(requestId, out _); }
        }
    }

    // Only correlates a rejected envelope. Never admits identity or reads params.
    private static string? ReadOversizeRequestId(string raw)
    {
        Span<byte> header = stackalloc byte[4096];
        int count = Encoding.UTF8.GetBytes(raw.AsSpan(0, Math.Min(raw.Length, 1024)), header);
        var reader = new Utf8JsonReader(header[..count], isFinalBlock: false, state: default);
        try
        {
            if (!reader.Read() || reader.TokenType != JsonTokenType.StartObject) return null;
            int seen = 0;
            string? id = null;
            while (reader.Read())
            {
                if (reader.TokenType != JsonTokenType.PropertyName || reader.CurrentDepth != 1) return null;
                if (reader.ValueTextEquals("params")) return seen == 15 ? id : null;
                int field = reader.ValueTextEquals("contract") ? 1 : reader.ValueTextEquals("surfaceToken") ? 2
                    : reader.ValueTextEquals("requestId") ? 4 : reader.ValueTextEquals("method") ? 8 : 0;
                if (field == 0 || (seen & field) != 0 || !reader.Read() || reader.TokenType != JsonTokenType.String) return null;
                seen |= field;
                if (field == 4)
                {
                    id = reader.GetString();
                    if (string.IsNullOrWhiteSpace(id) || id.Length > 128) return null;
                }
            }
        }
        catch (JsonException) { /* Malformed or incomplete bounded headers have no safe correlation. */ }
        return null;
    }

    private PluginSurfaceSession CurrentSurface(string token, string source) => CurrentSurface(token, source, out _);

    private PluginSurfaceSession CurrentSurface(string token, string source, out ProductSidecarGenerationSnapshot currentGeneration)
    {
        if (!_surfaces.TryGet(token, out var surface) || surface is null || surface.ApiVersion != "3.x"
            || surface.Context is null || string.IsNullOrWhiteSpace(surface.InstallationId) || !IsSameDocumentSource(surface.DocumentUri, source)) throw Error("plugin_source_denied");
        var generation = _generation();
        if (generation is null || generation.Identity.SessionEpoch != surface.Context.SessionGeneration
            || $"local:{Guid.Parse(generation.Identity.WorkspaceId):N}" != surface.ProjectKey
            || !generation.TryUseCurrent(() => true)) throw Error("plugin_session_stale");
        currentGeneration = generation;
        return surface;
    }

    /// <summary>
    /// A single-entry SPA may route internal pages through fragments; the
    /// document identity is scheme/host/path/query, so only fragment-only
    /// differences are accepted as the same document.
    /// </summary>
    private static bool IsSameDocumentSource(Uri document, string source)
    {
        if (string.Equals(document.AbsoluteUri, source, StringComparison.Ordinal)) return true;
        return Uri.TryCreate(source, UriKind.Absolute, out var current)
            && string.Equals(
                document.GetLeftPart(UriPartial.Query),
                current.GetLeftPart(UriPartial.Query),
                StringComparison.Ordinal);
    }

    private async Task<JsonElement> CallAsync(PluginSurfaceSession surface, string method, JsonElement parameters,
        CancellationToken token, string? cursor = null, JsonElement? dependencies = null, string? commitId = null,
        ProductSidecarGenerationSnapshot? auditGeneration = null, JsonElement? modelPlan = null, JsonElement? transactionPlan = null)
    {
        using var modelIo = method is "model.catalog" or "model.preview" or "model.commit" ? CancellationTokenSource.CreateLinkedTokenSource(token) : null;
        if (modelIo is not null)
        {
            modelIo.CancelAfter(method == "model.commit" ? TimeSpan.FromMinutes(2) : TimeSpan.FromSeconds(15));
            token = modelIo.Token;
        }
        bool terminalAudit = (method is "audit.finish" or "attachment.drop" or "import.drop" or "import.settle") && auditGeneration is not null;
        if (!terminalAudit) CurrentSurface(surface.SurfaceToken, surface.DocumentUri.AbsoluteUri);
        var generation = auditGeneration ?? _generation() ?? throw Error("plugin_session_stale");
        byte[] bytes = EncodeCall(surface, method, parameters, commitId ?? Guid.NewGuid().ToString("N"), cursor, dependencies,
            method == "context.read" && surface.InvocationContext is { } invocation ? JsonSerializer.SerializeToNode(new
            { invocation.SelectedKeys, invocation.QuerySnapshot, invocation.User }, Json) : null);
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(generation.Context.Origin, "/api/vibetable/v3/plugins/surface"));
        request.Headers.Add(generation.Context.SessionHeaderName, generation.Context.SessionSecret);
        request.Content = new ByteArrayContent(bytes);
        request.Content.Headers.ContentType = new("application/json");
        Task<HttpResponseMessage>? sending = null;
        if (terminalAudit) sending = _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token);
        else if (!generation.TryUseCurrent(() => { sending = _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token); return true; })) throw Error("plugin_session_stale");
        using var response = await sending!;
        using var stream = await response.Content.ReadAsStreamAsync(token);
        using var memory = new System.IO.MemoryStream();
        byte[] buffer = new byte[8192];
        int count;
        while ((count = await stream.ReadAsync(buffer, token)) > 0)
        { if (memory.Length + count > MaxBytes) throw Error("plugin_message_too_large"); memory.Write(buffer, 0, count); }
        using var document = JsonDocument.Parse(memory.ToArray());
        if (!response.IsSuccessStatusCode)
        {
            string code = document.RootElement.TryGetProperty("code", out var value) && value.ValueKind == JsonValueKind.String
                ? value.GetString()! : "plugin_request_failed";
            bool notCommitted = document.RootElement.TryGetProperty("commitOutcome", out var outcome)
                && outcome.ValueKind == JsonValueKind.String && outcome.GetString() == "not-committed"
                && CommitRejectionScopes.Any(scope => scope.Methods.Contains(method) && scope.Codes.Contains(code));
            throw new SurfaceAuthorityException(code, notCommitted);
        }
        // A fully read and validated commit receipt settles the captured run even
        // when retirement follows the response. Other responses require a live session.
        if (method == "mutation.commit") ValidateReceipt(document.RootElement, parameters);
        else if (method == "model.commit") ValidateModelReceipt(document.RootElement, surface, parameters, modelPlan);
        else if (method == "transaction.commit") ValidateTransactionResult(document.RootElement, surface, parameters.GetProperty("requestId").GetString()!, transactionPlan);
        else if (method == "transaction.configure") ValidateTransactionConfiguration(document.RootElement, parameters);
        else if (!terminalAudit) CurrentSurface(surface.SurfaceToken, surface.DocumentUri.AbsoluteUri);
        return document.RootElement.Clone();
    }

    /// <summary>
    /// The request envelope every authority call sends — principal, method, request id and the
    /// request — encoded and checked against the frame limit in exactly one place. snapshot.open
    /// runs its validate envelope through this same check before it publishes a handle.
    /// </summary>
    private static byte[] EncodeCall(PluginSurfaceSession surface, string method, JsonElement parameters, string requestId,
        string? cursor, JsonElement? dependencies, JsonNode? invocationContext)
    {
        var payload = SurfacePrincipal(surface);
        payload["method"] = method;
        payload["requestId"] = requestId;
        payload["request"] = JsonNode.Parse(parameters.GetRawText());
        if (cursor is not null) payload["cursor"] = cursor;
        if (dependencies is not null) payload["dependencies"] = JsonNode.Parse(dependencies.Value.GetRawText());
        if (invocationContext is not null) payload["invocationContext"] = invocationContext;
        byte[] bytes = Encoding.UTF8.GetBytes(payload.ToJsonString(method is "attachment.stage" or "output.stage.write" ? AttachmentStageJson : null));
        if (bytes.Length > (method == "attachment.stage" ? AttachmentStageRequestBytes : MaxBytes)) throw Error("plugin_message_too_large");
        return bytes;
    }

    private void Finish(string taskId, string state, PluginRuntimeResult? result = null, PluginRuntimeSafeError? error = null)
    { if (_tasks.FinishNative(taskId, state, result, error) is { } envelope) _reply.PostNotification("plugin.task.changed", envelope); }
    private static PluginRuntimeSafeError SafeError(string code) => new("vibetable.plugin-error.v1", code, "插件保存未完成，请核对任务及数据。", "none", null, null, null, new Dictionary<string, JsonElement>(), null);
    private static void ValidateReceipt(JsonElement receipt, JsonElement plan)
    {
        if (!receipt.TryGetProperty("contractVersion", out var version) || version.GetString() != "2.0"
            || !receipt.TryGetProperty("status", out var status) || status.GetString() is not ("applied" or "replayed")
            || !receipt.TryGetProperty("affectedRows", out var rows) || rows.ValueKind != JsonValueKind.Array
            || rows.GetArrayLength() != plan.GetProperty("operations").GetArrayLength()) throw Error("plugin_commit_unknown");
        int index = 0;
        foreach (var row in rows.EnumerateArray())
        {
            var operation = plan.GetProperty("operations")[index++];
            string expected = operation.GetProperty("kind").GetString() switch { "create" => "insert", "delete" => "delete", "setAttachments" => "setAttachments", _ => "update" };
            if (!row.TryGetProperty("operation", out var kind) || kind.GetString() != expected
                || !row.TryGetProperty("recordId", out var id) || id.ValueKind != JsonValueKind.String || string.IsNullOrEmpty(id.GetString())
                || expected != "insert" && id.GetString() != operation.GetProperty("primaryKey").GetString()) throw Error("plugin_commit_unknown");
        }
    }
    private static string ReadHandle(JsonElement parameters, string name)
    { if (parameters.ValueKind != JsonValueKind.Object || parameters.EnumerateObject().Count() != 1 || !parameters.TryGetProperty(name, out var value) || value.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(value.GetString())) throw Error("plugin_capability_invalid"); return value.GetString()!; }
    private static PluginSurfacePolicyException Error(string code) => new(code, "插件请求未完成。");
    /// <summary>
    /// Methods a background (pre-warmed) surface may call. This is the exact
    /// preparation set, nothing wider: observe the phase, read the completed
    /// model bindings (model.read is a pure read — repair needs preview+commit,
    /// both refused here), open and page one snapshot, release it, cancel reads.
    /// Every other method — writes, mutations, transactions, I/O, output, files,
    /// model configuration, attachments, subscriptions, datasets, storage —
    /// is refused with plugin_surface_background.
    /// </summary>
    internal static readonly HashSet<string> BackgroundMethods = new(StringComparer.Ordinal)
    {
        "request.cancel",
        "context.read",
        "model.read",
        "snapshot.open", "snapshot.page", "snapshot.readBatch", "snapshot.release",
    };
    private sealed record CommitRejectionScope(string[] Methods, string[] Codes);
    private static readonly CommitRejectionScope[] CommitRejectionScopes = LoadCommitRejectionScopes();
    private static CommitRejectionScope[] LoadCommitRejectionScopes()
    {
        using var stream = typeof(PluginSurfaceApi).Assembly.GetManifestResourceStream("VibeTable.Desktop.surface_commit_rejections.json")
            ?? throw new InvalidOperationException("Missing embedded plugin commit rejection catalog.");
        return JsonSerializer.Deserialize<CommitRejectionScope[]>(stream, Json)
            ?? throw new InvalidOperationException("Invalid embedded plugin commit rejection catalog.");
    }
    private sealed class SurfaceAuthorityException(string code, bool notCommitted) : Exception
    { internal string Code { get; } = code; internal bool NotCommitted { get; } = notCommitted; }
    private static string ReadBlockReply(string? id, object? result)
    {
        if (result is not JsonElement block) throw Error("plugin_capability_invalid");
        string encoded = block.GetProperty("base64").GetString() ?? throw Error("plugin_capability_invalid");
        if (encoded.Length > ((256 * 1024 + 2) / 3) * 4) throw Error("plugin_file_limit");
        byte[] bytes = Convert.FromBase64String(encoded);
        if (bytes.Length > 256 * 1024) throw Error("plugin_file_limit");
        using var output = new System.IO.MemoryStream();
        using (var writer = new Utf8JsonWriter(output))
        {
            writer.WriteStartObject();
            writer.WriteString("contract", Contract);
            writer.WriteString("requestId", id);
            writer.WriteStartObject("result");
            // Only base64 is emitted compactly. Other strings retain the default JSON encoder.
            // The complete JSON is posted with CoreWebView2Frame.PostWebMessageAsJson, never embedded in HTML.
            writer.WriteBase64String("base64", bytes);
            writer.WriteBoolean("eof", block.GetProperty("eof").GetBoolean());
            writer.WriteEndObject();
            writer.WriteEndObject();
        }
        return Encoding.UTF8.GetString(output.ToArray());
    }

    private static string Reply(string? id, object? result) => JsonSerializer.Serialize(new { contract = Contract, requestId = id, result }, Json);
    internal void Retire(string token)
    { _surfaces.Close(token); RetireState(token); }
    private void RetireState(string token)
    {
        ReleaseSubscriptions(token);
        ReleaseFiles(token);
        ReleaseDataIo(token);
        ReleaseOutputs(token);
        if (_states.TryRemove(token, out var state))
        { StopNetworkForSurface(state); state.Lifetime.Cancel(); state.Lifetime.Dispose(); foreach (var diff in state.DocumentDiffs.Values) ReleaseDocumentDiff(state, diff); foreach (var plan in state.Plans.Values) { ReleaseImportSource(plan.Source); TrackCleanup(DropAttachmentStagesAsync(state.Identity, plan.Attachments)); } state.Plans.Clear(); state.Cursors.Clear(); state.Datasets.Clear(); state.Snapshots.Clear(); }
    }
    public void Dispose() { _datasetExpiry.Dispose(); _surfaces.Closed -= RetireState; foreach (string token in _states.Keys) Retire(token); _ = DisposeHttpAsync(); }
    private void TrackCleanup(Task cleanup)
    {
        if (cleanup.IsCompleted) return;
        string id = Guid.NewGuid().ToString("N"); _cleanups[id] = cleanup;
        _ = ObserveCleanupAsync(id, cleanup);
    }
    private async Task ObserveCleanupAsync(string id, Task cleanup)
    { try { await cleanup.ConfigureAwait(false); } finally { _cleanups.TryRemove(id, out _); } }
    private async Task DisposeHttpAsync()
    { try { await DrainAsync().ConfigureAwait(false); } finally { _http.Dispose(); } }
    internal async Task DrainAsync(PluginProjectContext? nextContext = null)
    {
        foreach (var pair in _states) if (pair.Value.Identity.Context != nextContext) Retire(pair.Key);
        try { await Task.WhenAll(_writes.Values.Where(value => value.Context != nextContext).Select(value => value.Completion.Task).Concat(_cleanups.Values)).WaitAsync(TimeSpan.FromSeconds(6)); }
        catch (TimeoutException) { /* Unfinished durable started events remain unknown. */ }
    }
    internal bool HasWrites => !_writes.IsEmpty;
    private sealed record ApiRequest(string Contract, string SurfaceToken, string RequestId, string Method, JsonElement Params);
    private sealed record Cursor(JsonObject Query, string GoCursor, JsonElement Dependencies, DateTimeOffset Expires, string RequestId);
    private sealed record Plan(JsonElement Payload, int Count, DateTimeOffset Expires, ImportSource? Source = null, AttachmentStages? Attachments = null, bool Archive = false);
    private sealed class SurfaceState(PluginSurfaceSession identity)
    {
        internal Func<string, Func<Func<bool>, bool>, CancellationToken, Task<bool>>? FrameNotifier { get; set; }
        internal PluginSurfaceSession Identity { get; set; } = identity;
        internal CancellationTokenSource Lifetime { get; } = new();
        internal ConcurrentDictionary<string, CancellationTokenSource> Pending { get; } = new();
        // In-flight data.io.cancel requestIds; bounded independently of Pending.
        internal ConcurrentDictionary<string, bool> Cancelling { get; } = new();
        internal ConcurrentDictionary<string, bool> Cancelled { get; } = new();
        internal ConcurrentDictionary<string, bool> Seen { get; } = new();
        internal ConcurrentQueue<string> Order { get; } = new();
        internal ConcurrentDictionary<string, Cursor> Cursors { get; } = new();
        internal ConcurrentDictionary<string, Dataset> Datasets { get; } = new();
        internal ConcurrentDictionary<string, Snapshot> Snapshots { get; } = new();
        /// <summary>In-flight snapshot.open reservations; guarded by the snapshot gate, never by this object.</summary>
        internal int SnapshotOpens { get; set; }
        internal Queue<string> NetworkTimeouts { get; } = new();
        internal ConcurrentDictionary<Guid, OwnedDocumentDiff> DocumentDiffs { get; } = new();
        internal int DocumentDiffOpens { get; set; }
        internal ConcurrentDictionary<string, Plan> Plans { get; } = new();
    }
}
