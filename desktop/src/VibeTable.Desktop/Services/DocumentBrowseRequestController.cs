using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Text.Json;
using System.Text.Json.Serialization;
using VibeTable.Contracts;
using VibeTable.Workspace.Diff;
using VibeTable.Infrastructure.Diagnostics;

namespace VibeTable.Desktop.Services;

/// <summary>
/// Owns document browsing, host actions, and correlated revision comparison.
/// Capability validation, cancellation, and safe error mapping stay behind
/// the same dispatch interface used by production and interface tests.
/// </summary>
public sealed class DocumentBrowseRequestController
{
    private readonly IWebReplySink _reply;
    private readonly TimeSpan _readRecoveryTimeout;
    private readonly ConcurrentDictionary<string, DiffRequestState> _diffRequests = [];
    private readonly object _workspaceGate = new();
    private long _standalonePreview;
    private WorkspaceGeneration _workspace = WorkspaceGeneration.CreateEmpty();

    public DocumentBrowseRequestController(
        IWebReplySink reply,
        TimeSpan? readRecoveryTimeout = null)
    {
        _reply = reply ?? throw new ArgumentNullException(nameof(reply));
        _readRecoveryTimeout = readRecoveryTimeout ?? TimeSpan.FromSeconds(3);
        if (_readRecoveryTimeout <= TimeSpan.Zero)
            throw new ArgumentOutOfRangeException(nameof(readRecoveryTimeout));
    }

    public static bool Handles(string requestType)
        => requestType is
            "document.listRequested" or
            "document.unlinkedRecordsRequested" or
            "document.recordPinsRequested" or
            "document.recordSelectionVersionRequested" or
            "document.transferRequested" or
            "document.openRequested" or
            "document.revealRequested" or
            "document.previewRequested" or
            "document.diffRequested" or
            "document.diffCancelRequested" or
            "document.diffPageRequested" or
            "document.diffCloseRequested" or
            "document.diffExportRequested" or
            "document.pickRequested" or
            "document.relinkRequested";

    public void SetWorkspace(WorkspaceDocumentOsAdapter documents)
    {
        CancelDiffRequests();
        CurrentWorkspace()?.CloseDiffSessions();
        ArgumentNullException.ThrowIfNull(documents);
        TaskCompletionSource<WorkspaceGeneration> replacement;
        WorkspaceGeneration next;
        lock (_workspaceGate)
        {
            replacement = _workspace.Replacement;
            next = new WorkspaceGeneration(
                documents,
                checked(_workspace.Generation + 1),
                CreateReplacementSignal());
            Interlocked.Increment(ref _standalonePreview);
            _workspace = next;
        }
        replacement.TrySetResult(next);
    }

    public void RotateCapabilityEpoch()
    {
        CancelDiffRequests();
        CurrentWorkspace()?.RotateCapabilityEpoch();
    }

    public Task DispatchAsync(RoutedWebRequest request)
        => request.Type switch
        {
            "document.listRequested" => ListAsync(request),
            "document.unlinkedRecordsRequested" => ReadRecordSelectionAsync<RecordPageQuery>(
                request, "document.unlinkedRecordsLoaded", static query => query.IsValid(),
                static (documents, query, scope) => documents.ReadUnlinkedRecordsAsync(query, scope, CancellationToken.None)),
            "document.recordPinsRequested" => ReadRecordSelectionAsync<RecordPageQuery>(
                request, "document.recordPinsLoaded", static query => query.IsValid(),
                static (documents, query, scope) => documents.ReadRecordPinsAsync(query, scope, CancellationToken.None)),
            "document.recordSelectionVersionRequested" => ReadRecordSelectionAsync<DocumentRecordScopeInput>(
                request, "document.recordSelectionVersionLoaded", static query => query.IsValid(),
                static (documents, query, scope) => documents.ReadRecordSelectionVersionAsync(query, scope, CancellationToken.None)),
            "document.transferRequested" => TransferAsync(request),
            "document.openRequested" => RunActionAsync(request, "open"),
            "document.revealRequested" => RunActionAsync(request, "reveal"),
            "document.previewRequested" when GetString(request.Payload, "mode") is "pane" or "paneClose"
                => PreviewPaneAsync(request),
            "document.previewRequested" => RunActionAsync(request, "preview"),
            "document.diffRequested" => DiffAsync(request),
            "document.diffCancelRequested" => CancelDiffAsync(request),
            "document.diffPageRequested" => DiffPageAsync(request),
            "document.diffCloseRequested" => CloseDiffAsync(request),
            "document.diffExportRequested" => DiffExportAsync(request),
            "document.pickRequested" => RejectAsync(
                request,
                "文件导入协议尚未就绪。",
                "DOCUMENT_IMPORT_NOT_READY"),
            "document.relinkRequested" => RejectAsync(
                request,
                "文件重新定位协议尚未就绪。",
                "DOCUMENT_RELINK_NOT_READY"),
            _ => RejectAsync(request, "文档请求类型无效。", "UNKNOWN_TYPE"),
        };

    private async Task ReadRecordSelectionAsync<T>(
        RoutedWebRequest request,
        string responseType,
        Func<T, bool> validate,
        Func<WorkspaceDocumentOsAdapter, T, WorkspaceWireScope?, Task<JsonElement>> read) where T : class
    {
        WorkspaceGeneration? workspace = RequireWorkspaceGeneration(request);
        if (workspace is null)
            return;
        T query;
        try
        {
            query = request.Payload.Deserialize<T>(
                new JsonSerializerOptions { AllowDuplicateProperties = false }) ?? throw new JsonException();
            if (!validate(query))
                throw new JsonException();
        }
        catch (JsonException)
        {
            Reject(request, "记录范围或分页参数无效。", "FILE_QUERY_INVALID");
            return;
        }

        try
        {
            var documents = workspace.Documents!;
            JsonElement result = await read(documents, query, request.Scope).ConfigureAwait(false);
            if (CurrentWorkspaceGeneration().Generation != workspace.Generation ||
                !documents.MatchesScope(request.Scope))
            {
                Reject(request, "工作区会话已切换，请刷新后重试。", "DOCUMENT_SESSION_STALE");
                return;
            }
            _reply.PostResponse(responseType, request.RequestId, result);
        }
        catch (Exception exception)
        {
            PostFailure(request, exception, "DOCUMENT_LIST_FAILED");
        }
    }

    private async Task ListAsync(RoutedWebRequest request)
    {
        WorkspaceGeneration? workspace = RequireWorkspaceGeneration(request);
        if (workspace is null)
            return;
        string? authority = GetString(request.Payload, "authority");
        if (!string.Equals(authority, "workspace", StringComparison.Ordinal))
        {
            _reply.PostOperationFailed(
                request.RequestId,
                "当前入口仅支持本地工作区文档。",
                "DOCUMENT_AUTHORITY_UNSUPPORTED");
            return;
        }
        if (!TryGetProperty(request.Payload, "scope", out JsonElement scope)
            || scope.ValueKind != JsonValueKind.Object)
        {
            Reject(request, "缺少文件范围。", "BAD_PAYLOAD");
            return;
        }

        try
        {
            DocumentListPayload result = await ListWithRecoveryAsync(
                workspace,
                request,
                scope).ConfigureAwait(false);
            _reply.PostResponse("document.listLoaded", request.RequestId, result);
        }
        catch (DocumentRequestPayloadException exception)
        {
            Reject(request, exception.Message, exception.Code);
        }
        catch (Exception exception)
        {
            PostFailure(request, exception, "DOCUMENT_LIST_FAILED");
        }
    }

    private async Task<DocumentListPayload> ListWithRecoveryAsync(
        WorkspaceGeneration workspace,
        RoutedWebRequest request,
        JsonElement scope)
    {
        long deadline = Stopwatch.GetTimestamp()
            + (long)(_readRecoveryTimeout.TotalSeconds * Stopwatch.Frequency);
        try
        {
            // Keep the dispatcher's admission order for a replacement read
            // whether it is already available or arrives after a wait.
            return await ExecuteListAsync(
                workspace.Documents!,
                request,
                scope);
        }
        catch (Exception exception) when (IsTransientListFailure(exception))
        {
            WorkspaceGeneration replacement = await WaitForCurrentReplacementAsync(
                workspace,
                request.Scope,
                deadline);
            try
            {
                return await ExecuteListAsync(
                    replacement.Documents!,
                    request,
                    scope).ConfigureAwait(false);
            }
            catch (Exception retryException) when (IsTransientListFailure(retryException))
            {
                throw BackendUnavailable();
            }
        }
    }

    private static Task<DocumentListPayload> ExecuteListAsync(
        WorkspaceDocumentOsAdapter documents,
        RoutedWebRequest request,
        JsonElement scope)
        => GetString(scope, "kind") switch
        {
            "global" => ListGlobalAsync(documents, request),
            "record" => ListRecordAsync(documents, request, scope),
            _ => throw new DocumentRequestPayloadException(
                "未知文件范围。",
                "BAD_PAYLOAD"),
        };

    private async Task<WorkspaceGeneration> WaitForCurrentReplacementAsync(
        WorkspaceGeneration attempted,
        WorkspaceWireScope? requestScope,
        long deadline)
    {
        while (true)
        {
            WorkspaceGeneration current = CurrentWorkspaceGeneration();
            if (current.Generation != attempted.Generation)
            {
                if (!current.Documents!.MatchesScope(requestScope))
                {
                    throw new DocumentFileOperationException(
                        "工作区会话已切换，请刷新后重试。",
                        "DOCUMENT_SESSION_STALE");
                }
                return current;
            }
            long remainingTicks = deadline - Stopwatch.GetTimestamp();
            if (remainingTicks <= 0)
                throw BackendUnavailable();
            using var timeout = new CancellationTokenSource(
                TimeSpan.FromSeconds(
                    remainingTicks / (double)Stopwatch.Frequency));
            try
            {
                _ = await attempted.Replacement.Task.WaitAsync(
                    timeout.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (timeout.IsCancellationRequested)
            {
                throw BackendUnavailable();
            }
            current = CurrentWorkspaceGeneration();
            if (!current.Documents!.MatchesScope(requestScope))
            {
                throw new DocumentFileOperationException(
                    "工作区会话已切换，请刷新后重试。",
                    "DOCUMENT_SESSION_STALE");
            }
            return current;
        }
    }

    private static DocumentFileOperationException BackendUnavailable()
        => new(
            "本地数据服务尚未恢复。",
            "BACKEND_UNAVAILABLE");

    private static bool IsTransientListFailure(Exception exception)
        => exception is HttpRequestException or
            IOException or
            ObjectDisposedException or
            TaskCanceledException;

    private static async Task<DocumentListPayload> ListGlobalAsync(
        WorkspaceDocumentOsAdapter documents,
        RoutedWebRequest request)
    {
        DocumentQueryInput query = DocumentQueryInput.Default;
        if (TryGetProperty(request.Payload, "query", out JsonElement raw))
        {
            try
            {
                query = JsonSerializer.Deserialize<DocumentQueryInput>(
                    raw.GetRawText(),
                    new JsonSerializerOptions
                    {
                        PropertyNameCaseInsensitive = false,
                        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
                    }) ?? throw new JsonException();
            }
            catch (JsonException)
            {
                throw new DocumentRequestPayloadException(
                    "文件查询参数无效。",
                    "FILE_QUERY_INVALID");
            }
        }
        return await documents.ListGlobalAsync(CancellationToken.None, query)
            .ConfigureAwait(false);
    }

    private static async Task<DocumentListPayload> ListRecordAsync(
        WorkspaceDocumentOsAdapter documents,
        RoutedWebRequest request,
        JsonElement scope)
    {
        string? collection = GetString(scope, "collection");
        string? itemId = GetScalarString(scope, "itemId");
        if (string.IsNullOrWhiteSpace(collection)
            || string.IsNullOrWhiteSpace(itemId))
        {
            throw new DocumentRequestPayloadException(
                "记录文件范围缺少 collection 或 itemId。",
                "BAD_PAYLOAD");
        }
        return await documents.ListRecordAsync(
            collection,
            itemId,
            CancellationToken.None).ConfigureAwait(false);
    }

    private async Task ExportRevisionAsync(RoutedWebRequest request, WorkspaceDocumentOsAdapter documents)
    {
        JsonElement payload = request.Payload;
        if (!HasExactProperties(payload, "action", "entryHandle", "documentId", "revisionId") ||
            GetString(payload, "entryHandle") is not { Length: > 0 } handle ||
            !TryReadId(payload, "documentId", out Guid documentId) ||
            !TryReadId(payload, "revisionId", out Guid revisionId))
        {
            Reject(request, "固定版导出参数无效。", "BAD_PAYLOAD");
            return;
        }
        if (request.Scope is null || !documents.MatchesScope(request.Scope))
        {
            Reject(request, "工作区会话已切换。", "DOCUMENT_SESSION_STALE");
            return;
        }
        try
        {
            string? fileName = await documents.ExportRevisionAsync(handle, documentId, revisionId,
                () => ReferenceEquals(documents, CurrentWorkspace())).ConfigureAwait(false);
            _reply.PostResponse("document.actionCompleted", request.RequestId, new
            {
                action = "exportRevision", entryHandle = handle, revisionId, count = fileName is null ? 0 : 1, fileName,
            });
        }
        catch (Exception exception)
        {
            PostFailure(request, exception, "DOCUMENT_REVISION_EXPORT_FAILED");
        }
    }

    private async Task ExportRecordPinsAsync(RoutedWebRequest request)
    {
        var workspace = RequireWorkspaceGeneration(request);
        if (workspace is null) return;
        var documents = workspace.Documents!;
        if (request.Scope is null || !documents.MatchesScope(request.Scope))
        {
            Reject(request, "工作区会话已切换。", "DOCUMENT_SESSION_STALE");
            return;
        }
        RecordPinExportRequest batch;
        try
        {
            batch = request.Payload.Deserialize<RecordPinExportRequest>(new JsonSerializerOptions
            {
                PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
                UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
                AllowDuplicateProperties = false,
            }) ?? throw new JsonException();
            if (!batch.IsValid()) throw new JsonException();
        }
        catch (JsonException)
        {
            Reject(request, "固定版交付清单无效。", "BAD_PAYLOAD");
            return;
        }
        try
        {
            var receipt = await documents.ExportRecordPinsAsync(batch, request.Scope,
                () => CurrentWorkspaceGeneration().Generation == workspace.Generation).ConfigureAwait(false);
            _reply.PostResponse("document.actionCompleted", request.RequestId, receipt);
        }
        catch (Exception error)
        {
            PostFailure(request, error, "DOCUMENT_REVISION_EXPORT_FAILED");
        }
    }

    private async Task TransferAsync(RoutedWebRequest request)
    {
        if (GetString(request.Payload, "action") == "exportRevisions")
        {
            await ExportRecordPinsAsync(request).ConfigureAwait(false);
            return;
        }
        var documents = RequireWorkspace(request);
        if (documents is null) return;
        string? action = GetString(request.Payload, "action");
        if (action == "exportRevision")
        {
            await ExportRevisionAsync(request, documents).ConfigureAwait(false);
            return;
        }
        if (action is not ("copy" or "export" or "exportFolders" or "paste" or "cut" or "checkCut") ||
            !TryGetProperty(request.Payload, "handles", out var array) || array.ValueKind != JsonValueKind.Array ||
            array.GetArrayLength() > 500 || (action is "paste" or "checkCut") != (array.GetArrayLength() == 0) ||
            array.EnumerateArray().Any(item => item.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(item.GetString())))
        {
            Reject(request, "文件选择无效。", "BAD_PAYLOAD");
            return;
        }
        int pastedCount = 0;
        try
        {
            string[] handles = array.EnumerateArray().Select(item => item.GetString()!).Distinct(StringComparer.Ordinal).ToArray();
            int count = await documents.TransferAsync(action, handles, GetString(request.Payload, "folder") ?? "", () => pastedCount++);
            _reply.PostResponse("document.actionCompleted", request.RequestId, new { action, count });
        }
        catch (DocumentFileOperationException failure)
        {
            _reply.PostOperationFailed(request.RequestId, failure.Message, failure.Code);
        }
        catch (Exception exception)
        {
            PostFailure(request, exception, "DOCUMENT_ACTION_FAILED");
        }
        finally
        {
            if (pastedCount > 0 && ReferenceEquals(documents, CurrentWorkspace()))
                _reply.PostNotification("document.workspaceChanged", new { reason = "import", affectedCount = pastedCount });
        }
    }

    private async Task PreviewPaneAsync(RoutedWebRequest request)
    {
        var documents = RequireWorkspace(request);
        if (documents is null) return;
        string? handle = GetString(request.Payload, "entryHandle");
        bool closing = GetString(request.Payload, "mode") == "paneClose";
        if (string.IsNullOrEmpty(handle) || !Guid.TryParseExact(GetString(request.Payload, "paneId"), "D", out var id)
            || id == Guid.Empty || !(closing
                ? HasExactProperties(request.Payload, "mode", "entryHandle", "paneId")
                : HasExactProperties(request.Payload, "mode", "entryHandle", "paneId", "bounds")))
        {
            Reject(request, "预览参数无效。", "BAD_PAYLOAD");
            return;
        }
        try
        {
            bool shown = false;
            if (closing) documents.Pane?.Close(id);
            else
            {
                if (!request.Payload.TryGetProperty("bounds", out var value) ||
                    !HasExactProperties(value, "left", "top", "right", "bottom") ||
                    value.EnumerateObject().Any(field => field.Value.ValueKind != JsonValueKind.Number) ||
                    value.Deserialize<PaneBounds>(JsonSerializerOptions.Web) is not { Valid: true } bounds)
                {
                    Reject(request, "预览位置无效。", "BAD_PAYLOAD");
                    return;
                }
                void EnsureCurrent()
                {
                    if (!ReferenceEquals(documents, CurrentWorkspace()))
                        throw new DocumentFileOperationException("工作区会话已切换。", "DOCUMENT_SESSION_STALE");
                }
                void AuthorizeDisplay()
                {
                    EnsureCurrent();
                    documents.ValidateInlinePreviewHandle(handle);
                }
                var outcome = await documents.OpenPaneAsync(handle, id, bounds, AuthorizeDisplay, () =>
                {
                    if (ReferenceEquals(documents, CurrentWorkspace()))
                        _reply.PostNotification("document.actionCompleted",
                            new { entryHandle = handle, action = "preview", paneId = id, paneExited = true });
                }).ConfigureAwait(false);
                EnsureCurrent();
                // A dismissed pane cannot show content or request a fallback from a retired page.
                if (outcome != PaneOpenResult.Dismissed)
                    documents.ValidateInlinePreviewHandle(handle);
                shown = outcome == PaneOpenResult.Shown;
            }
            _reply.PostResponse("document.actionCompleted", request.RequestId,
                new { entryHandle = handle, action = "preview", paneId = id, shown });
        }
        catch (Exception error)
        {
            documents.Pane?.Close(id);
            PostFailure(request, error, "DOCUMENT_ACTION_FAILED");
        }
    }

    internal Func<Func<Task>, Task> QueueAction { get; init; } = Task.Run;

    private Task RunActionAsync(RoutedWebRequest request, string action)
    {
        // Reserve in dispatch order, before the thread pool can reorder two
        // clicks. Inline excerpts and the embedded pane have separate owners.
        long preview = action == "preview" && GetString(request.Payload, "mode") is not ("inline" or "text")
            ? Interlocked.Increment(ref _standalonePreview)
            : 0;
        return QueueAction(() => RunAction(request, action, preview));
    }

    private async Task RunAction(RoutedWebRequest request, string action, long previewRequest)
    {
        WorkspaceDocumentOsAdapter? documents = RequireWorkspace(request);
        if (documents is null)
            return;
        string? handle = GetString(request.Payload, "entryHandle");
        if (string.IsNullOrWhiteSpace(handle))
        {
            Reject(request, "缺少文档授权。", "BAD_PAYLOAD");
            return;
        }
        try
        {
            if (action == "preview" && GetString(request.Payload, "mode") is "inline" or "text")
            {
                object preview = await documents.ReadInlinePreviewAsync(handle, GetString(request.Payload, "mode") == "text").ConfigureAwait(false);
                if (!ReferenceEquals(documents, CurrentWorkspace()))
                    throw new DocumentFileOperationException("工作区会话已切换，请刷新后重试。", "DOCUMENT_SESSION_STALE");
                documents.ValidateInlinePreviewHandle(handle);
                _reply.PostResponse("document.actionCompleted", request.RequestId, new { entryHandle = handle, action, preview });
                return;
            }
            switch (action)
            {
                case "preview":
                    documents.Preview(handle, () =>
                    {
                        if (Volatile.Read(ref _standalonePreview) != previewRequest)
                            throw new DocumentFileOperationException(
                                "预览请求已失效，请重新选择文件。", "DOCUMENT_SESSION_STALE");
                    });
                    break;
                case "reveal": documents.Reveal(handle); break;
                case "open":
                    await OpenAsync(request, documents, handle).ConfigureAwait(false);
                    break;
                default: throw new InvalidOperationException();
            }
            _reply.PostResponse(
                "document.actionCompleted",
                request.RequestId,
                new { entryHandle = handle, action });
        }
        catch (DocumentRequestPayloadException exception)
        {
            Reject(request, exception.Message, exception.Code);
        }
        catch (Exception exception)
        {
            PostFailure(request, exception, "DOCUMENT_ACTION_FAILED");
        }
    }

    private Task OpenAsync(RoutedWebRequest request, WorkspaceDocumentOsAdapter documents, string handle)
    {
        JsonElement payload = request.Payload;
        if (request.Scope is not null && !documents.MatchesScope(request.Scope))
            throw new DocumentFileOperationException("工作区会话已切换。", "DOCUMENT_SESSION_STALE");
        if (HasExactProperties(payload, "entryHandle"))
        {
            documents.Open(handle);
            return Task.CompletedTask;
        }
        string? mode = GetString(payload, "mode");
        if (mode == "chooseApplication" && HasExactProperties(payload, "entryHandle", "mode"))
        {
            documents.OpenWith(handle);
            return Task.CompletedTask;
        }
        if (mode is not ("revision" or "effective") ||
            !HasExactProperties(payload, "entryHandle", "mode", "documentId", "revisionId") ||
            !TryReadId(payload, "documentId", out Guid documentId) || !TryReadId(payload, "revisionId", out Guid revisionId))
            throw new DocumentRequestPayloadException("文档打开参数无效。", "BAD_PAYLOAD");
        if (request.Scope is null)
            throw new DocumentRequestPayloadException("缺少工作区会话。", "BAD_WORKSPACE_SCOPE");
        return documents.OpenRevisionAsync(handle, documentId, revisionId, requireEffective: mode == "effective",
            isCurrentWorkspace: () => ReferenceEquals(documents, CurrentWorkspace()));
    }

    private static bool TryReadId(JsonElement payload, string name, out Guid id)
    {
        string? value = GetString(payload, name);
        return Guid.TryParseExact(value, "D", out id) && id != Guid.Empty &&
            string.Equals(value, id.ToString("D"), StringComparison.OrdinalIgnoreCase);
    }

    private async Task DiffAsync(RoutedWebRequest request)
    {
        WorkspaceDocumentOsAdapter? documents = RequireWorkspace(request);
        if (documents is null)
            return;
        if (!TryCreateDiffState(request, out string operationId, out DiffRequestState state))
            return;
        try
        {
            DocumentDiffSessionResult result = await documents.CompareAsync(
                state.EntryHandle,
                state.HistoricalRevisionId,
                state.ExpectedEffectiveRevisionId,
                state.Token).ConfigureAwait(false);
            if (state.Token.IsCancellationRequested || !ReferenceEquals(documents, CurrentWorkspace()))
            {
                if (result.Session is not null) documents.CloseDiffSession(result.Session.SessionId);
                result = DocumentDiffSessionResult.Failed(ReferenceEquals(documents, CurrentWorkspace())
                    ? DocumentDiffSessionFailure.Cancelled : DocumentDiffSessionFailure.Stale);
            }
            _reply.PostResponse("document.diffCompleted", request.RequestId, result);
        }
        catch (Exception exception)
        {
            PostFailure(request, exception, "DOCUMENT_DIFF_FAILED");
        }
        finally
        {
            _diffRequests.TryRemove(operationId, out _);
            state.Dispose();
        }
    }

    private async Task DiffPageAsync(RoutedWebRequest request)
    {
        WorkspaceDocumentOsAdapter? documents = RequireWorkspace(request);
        if (documents is null) return;
        try
        {
            if (!HasExactProperties(request.Payload, "sessionId", "cursor", "limit")) throw new JsonException();
            var page = JsonSerializer.Deserialize<DocumentDiffChangePageRequest>(request.Payload.GetRawText(),
                new JsonSerializerOptions(JsonSerializerDefaults.Web)
                { UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow }) ?? throw new JsonException();
            DocumentDiffChangePageResult result = await documents.ReadDiffPageAsync(page, CancellationToken.None)
                .ConfigureAwait(false);
            if (!ReferenceEquals(documents, CurrentWorkspace()))
            {
                documents.CloseDiffSession(page.SessionId);
                result = DocumentDiffChangePageResult.Failed(DocumentDiffPageFailure.Stale);
            }
            _reply.PostResponse("document.diffPageCompleted", request.RequestId, result);
        }
        catch (Exception exception) when (exception is JsonException or ArgumentException)
        {
            Reject(request, "文档比较分页参数无效。", "BAD_PAYLOAD");
        }
        catch (Exception exception) { PostFailure(request, exception, "DOCUMENT_DIFF_FAILED"); }
    }

    private Task CloseDiffAsync(RoutedWebRequest request)
    {
        WorkspaceDocumentOsAdapter? documents = RequireWorkspace(request);
        if (documents is null) return Task.CompletedTask;
        if (!HasExactProperties(request.Payload, "sessionId") ||
            !Guid.TryParseExact(GetString(request.Payload, "sessionId"), "D", out Guid id) || id == Guid.Empty)
        {
            Reject(request, "文档比较会话参数无效。", "BAD_PAYLOAD");
            return Task.CompletedTask;
        }
        documents.CloseDiffSession(id);
        _reply.PostResponse("document.diffCloseCompleted", request.RequestId, new { sessionId = id });
        return Task.CompletedTask;
    }

    private async Task DiffExportAsync(RoutedWebRequest request)
    {
        WorkspaceGeneration? workspace = RequireWorkspaceGeneration(request);
        if (workspace is null) return;
        string? format = GetString(request.Payload, "format");
        if (!HasExactProperties(request.Payload, "sessionId", "format") ||
            !Guid.TryParseExact(GetString(request.Payload, "sessionId"), "D", out Guid sessionId) ||
            sessionId == Guid.Empty || format is not ("html" or "json"))
        {
            Reject(request, "文档差异报告导出参数无效。", "BAD_PAYLOAD");
            return;
        }
        try
        {
            DocumentDiffExportResult result = await workspace.Documents!.ExportDiffReportAsync(
                sessionId, format, CancellationToken.None).ConfigureAwait(false);
            lock (_workspaceGate)
            {
                if (!ReferenceEquals(workspace, _workspace))
                    Reject(request, "工作区会话已切换，请刷新后重试。", "DOCUMENT_SESSION_STALE");
                else if (result.Failure is "stale" or "sessionExpired")
                    Reject(request, "比较会话已失效，未生成差异报告；请重新比较后再导出。", "DOCUMENT_DIFF_EXPORT_STALE");
                else
                    _reply.PostResponse("document.diffExportCompleted", request.RequestId, result);
            }
        }
        catch (Exception exception) { PostFailure(request, exception, "DOCUMENT_DIFF_EXPORT_FAILED"); }
    }

    private bool TryCreateDiffState(
        RoutedWebRequest request,
        out string operationId,
        out DiffRequestState state)
    {
        operationId = string.Empty;
        state = null!;
        if (!HasExactProperties(
            request.Payload,
            "entryHandle",
            "historicalRevisionId",
            "expectedEffectiveRevisionId",
            "operationId"))
        {
            Reject(request, "文档比较参数无效。", "BAD_PAYLOAD");
            return false;
        }
        string? handle = GetString(request.Payload, "entryHandle");
        string? historicalRevisionId = GetString(
            request.Payload,
            "historicalRevisionId");
        string? expectedEffectiveRevisionId = GetString(
            request.Payload,
            "expectedEffectiveRevisionId");
        string? rawOperationId = GetString(request.Payload, "operationId");
        if (string.IsNullOrWhiteSpace(handle)
            || string.IsNullOrWhiteSpace(historicalRevisionId)
            || string.IsNullOrWhiteSpace(expectedEffectiveRevisionId)
            || !Guid.TryParseExact(rawOperationId, "D", out Guid parsedOperationId))
        {
            Reject(request, "文档比较参数无效。", "BAD_PAYLOAD");
            return false;
        }
        operationId = parsedOperationId.ToString("D");
        var candidate = new DiffRequestState(
            handle,
            historicalRevisionId,
            expectedEffectiveRevisionId,
            new CancellationTokenSource());
        if (!_diffRequests.TryAdd(operationId, candidate))
        {
            candidate.Dispose();
            Reject(
                request,
                "文档比较请求身份重复。",
                "DOCUMENT_DIFF_REQUEST_DUPLICATE");
            return false;
        }
        state = candidate;
        return true;
    }

    private Task CancelDiffAsync(RoutedWebRequest request)
    {
        if (!HasExactProperties(request.Payload, "entryHandle", "operationId"))
        {
            Reject(request, "文档比较取消参数无效。", "BAD_PAYLOAD");
            return Task.CompletedTask;
        }
        string? entryHandle = GetString(request.Payload, "entryHandle");
        string? rawOperationId = GetString(request.Payload, "operationId");
        if (string.IsNullOrWhiteSpace(entryHandle)
            || !Guid.TryParseExact(rawOperationId, "D", out Guid parsedOperationId))
        {
            Reject(request, "文档比较取消参数无效。", "BAD_PAYLOAD");
            return Task.CompletedTask;
        }
        bool cancelled = _diffRequests.TryGetValue(
                parsedOperationId.ToString("D"),
                out DiffRequestState? state)
            && string.Equals(
                state.EntryHandle,
                entryHandle,
                StringComparison.Ordinal);
        if (cancelled)
            state!.TryCancel();
        _reply.PostResponse(
            "document.diffCancelCompleted",
            request.RequestId,
            new { entryHandle, cancelled });
        return Task.CompletedTask;
    }

    private void CancelDiffRequests()
    {
        foreach (DiffRequestState state in _diffRequests.Values)
            state.TryCancel();
    }

    private WorkspaceDocumentOsAdapter? RequireWorkspace(RoutedWebRequest request)
    {
        WorkspaceDocumentOsAdapter? documents = CurrentWorkspace();
        if (documents is null)
        {
            Reject(
                request,
                "文档工作区尚未连接。",
                "DOCUMENT_WORKSPACE_UNAVAILABLE");
        }
        return documents;
    }

    private WorkspaceGeneration? RequireWorkspaceGeneration(
        RoutedWebRequest request)
    {
        WorkspaceGeneration workspace;
        lock (_workspaceGate)
            workspace = _workspace;
        if (workspace.Documents is null)
        {
            Reject(
                request,
                "文档工作区尚未连接。",
                "DOCUMENT_WORKSPACE_UNAVAILABLE");
            return null;
        }
        return workspace;
    }

    private WorkspaceDocumentOsAdapter? CurrentWorkspace()
    {
        lock (_workspaceGate)
            return _workspace.Documents;
    }

    private WorkspaceGeneration CurrentWorkspaceGeneration()
    {
        lock (_workspaceGate)
            return _workspace;
    }

    private void PostFailure(
        RoutedWebRequest request,
        Exception exception,
        string fallbackCode)
    {
        string candidateCode = exception switch
        {
            DocumentCapabilityException value => value.Code,
            DocumentFileOperationException value => value.Code,
            DocumentPreviewException value => value.Code,
            _ => fallbackCode,
        };
        (string code, string message) = GetSafeFailure(
            candidateCode,
            fallbackCode);
        Trace.TraceError(DiagnosticEvent.Failure(
            "VibeTable.Desktop.DocumentBrowseRequestController",
            "document",
            code));
        _reply.PostOperationFailed(request.RequestId, message, code);
    }

    private static (string Code, string Message) GetSafeFailure(
        string candidateCode,
        string fallbackCode)
        => candidateCode switch
        {
            "DOCUMENT_HANDLE_INVALID" =>
                (candidateCode, "文档授权已失效，请刷新文件列表后重试。"),
            "DOCUMENT_HANDLE_EXPIRED" =>
                (candidateCode, "文档授权已过期，请刷新文件列表后重试。"),
            "DOCUMENT_CAPABILITY_DENIED" =>
                (candidateCode, "当前文档不允许执行此操作。"),
            "REVISION_HANDLE_INVALID" =>
                (candidateCode, "版本授权已失效，请重新打开版本历史。"),
            "REVISION_HANDLE_EXPIRED" =>
                (candidateCode, "版本授权已过期，请重新打开版本历史。"),
            "REVISION_CAPABILITY_DENIED" =>
                (candidateCode, "当前版本不允许执行此操作。"),
            "DOCUMENT_REVISION_UNAVAILABLE" =>
                (candidateCode, "引用的文件版本已删除、不可读取或文档已变更，未打开文件。请刷新后重试。"),
            "DOCUMENT_REVISION_TYPE_UNSUPPORTED" =>
                (candidateCode, "不支持打开此类型的引用文件。"),
            "DOCUMENT_LINK_UNAVAILABLE" =>
                (candidateCode, "当前文档没有可解除的记录关联。"),
            "DOCUMENT_WORKSPACE_UNAVAILABLE" =>
                (candidateCode, "文档工作区尚未连接。"),
            "DOCUMENT_SESSION_STALE" =>
                (candidateCode, "工作区会话已切换，请刷新后重试。"),
            "file_history.references_unavailable" =>
                (candidateCode, "无法读取记录引用，请刷新后重试。"),
            "file_history.cursor_stale" =>
                (candidateCode, "文件列表或记录引用已变化，请刷新后继续。"),
            "DOCUMENT_LIST_UNAVAILABLE" =>
                (candidateCode, "当前工作区不支持文件列表。"),
            "DOCUMENT_LIST_INVALID" =>
                (candidateCode, "文件列表响应无效，请稍后重试。"),
            "BACKEND_UNAVAILABLE" =>
                (candidateCode, "本地数据服务尚未恢复，请稍后重试。"),
            "WORKSPACE_UNMOUNTED" =>
                (candidateCode, "此工作区尚未挂载到本机。"),
            "DOCUMENT_MISSING" =>
                (candidateCode, "文件已移动或删除，请重新定位。"),
            "PREVIEW_HANDLER_UNAVAILABLE" =>
                (candidateCode, "系统没有可用的文件预览器，请使用默认应用打开。"),
            "PREVIEW_HOST_CREATE_FAILED" =>
                (candidateCode, "无法创建文件预览窗口，请稍后重试。"),
            "PREVIEW_HANDLER_FAILED" =>
                (candidateCode, "文件预览失败，请使用默认应用打开。"),
            "DOCUMENT_LIST_FAILED" =>
                (candidateCode, "文件列表加载失败，请稍后重试。"),
            "DOCUMENT_HISTORY_FAILED" =>
                (candidateCode, "版本历史加载失败，请稍后重试。"),
            "DOCUMENT_ACTION_FAILED" =>
                (candidateCode, "文档操作失败，请稍后重试。"),
            "DOCUMENT_DIFF_EXPORT_STALE" =>
                (candidateCode, "比较会话已失效，未生成差异报告；请重新比较后再导出。"),
            "DOCUMENT_DIFF_EXPORT_FAILED" =>
                (candidateCode, "差异报告导出失败，请重试。"),
            "DOCUMENT_DIFF_EXPORT_UNAVAILABLE" =>
                (candidateCode, "当前桌面宿主未提供差异报告导出能力。"),
            "DOCUMENT_PINS_CHANGED" =>
                (candidateCode, "记录或固定版已变化，请刷新后再核对。"),
            "DOCUMENT_EXPORT_DUPLICATE" =>
                (candidateCode, "所选固定版将产生同名文件，请分开导出。"),
            "DOCUMENT_EXPORT_BUSY" =>
                (candidateCode, "正在导出固定版，请等待本次操作完成。"),
            "DOCUMENT_EXPORT_OCCUPIED" =>
                (candidateCode, "导出目标已存在，请选择其他文件夹。"),
            "DOCUMENT_EXPORT_INTERRUPTED" =>
                (candidateCode, "导出中断，请先核对目标文件夹。"),
            "DOCUMENT_REVISION_EXPORT_FAILED" =>
                (candidateCode, "固定版导出失败，请检查目标文件夹。"),
            "DOCUMENT_EXPORT_CONFLICT" =>
                (candidateCode, "导出目标不可用：请选择工作区以外、没有同名文件的文件夹。"),
            _ => GetSafeFallback(fallbackCode),
        };

    private static (string Code, string Message) GetSafeFallback(string fallbackCode)
        => fallbackCode switch
        {
            "DOCUMENT_LIST_FAILED" =>
                (fallbackCode, "文件列表加载失败，请稍后重试。"),
            "DOCUMENT_HISTORY_FAILED" =>
                (fallbackCode, "版本历史加载失败，请稍后重试。"),
            "DOCUMENT_ACTION_FAILED" =>
                (fallbackCode, "文档操作失败，请稍后重试。"),
            "DOCUMENT_REVISION_EXPORT_FAILED" =>
                (fallbackCode, "固定版导出结果未知，请核对目标文件夹。"),
            "DOCUMENT_DIFF_EXPORT_FAILED" =>
                (fallbackCode, "差异报告导出失败，请重试。"),
            _ => ("DOCUMENT_OPERATION_FAILED", "文档操作失败，请稍后重试。"),
        };

    private Task RejectAsync(
        RoutedWebRequest request,
        string message,
        string code)
    {
        Reject(request, message, code);
        return Task.CompletedTask;
    }

    private void Reject(RoutedWebRequest request, string message, string code)
        => _reply.PostOperationFailed(request.RequestId, message, code);

    private static bool HasExactProperties(
        JsonElement value,
        params string[] expected)
        => value.ValueKind == JsonValueKind.Object
            && value.EnumerateObject()
                .Select(property => property.Name)
                .Order(StringComparer.Ordinal)
                .SequenceEqual(
                    expected.Order(StringComparer.Ordinal),
                    StringComparer.Ordinal);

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

    private sealed class DiffRequestState(
        string entryHandle,
        string historicalRevisionId,
        string expectedEffectiveRevisionId,
        CancellationTokenSource cancellation) : IDisposable
    {
        public string EntryHandle { get; } = entryHandle;
        public string HistoricalRevisionId { get; } = historicalRevisionId;
        public string ExpectedEffectiveRevisionId { get; } = expectedEffectiveRevisionId;
        public CancellationToken Token => cancellation.Token;

        public void TryCancel()
        {
            try
            {
                cancellation.Cancel();
            }
            catch (ObjectDisposedException)
            {
            }
        }

        public void Dispose() => cancellation.Dispose();
    }

    private sealed record WorkspaceGeneration(
        WorkspaceDocumentOsAdapter? Documents,
        long Generation,
        TaskCompletionSource<WorkspaceGeneration> Replacement)
    {
        public static WorkspaceGeneration CreateEmpty()
            => new(null, 0, CreateReplacementSignal());
    }

    private static TaskCompletionSource<WorkspaceGeneration>
        CreateReplacementSignal()
        => new(TaskCreationOptions.RunContinuationsAsynchronously);

    private sealed class DocumentRequestPayloadException(
        string message,
        string code) : Exception(message)
    {
        public string Code { get; } = code;
    }
}
