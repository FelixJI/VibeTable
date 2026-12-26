using System;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using VibeTable.Contracts;

namespace VibeTable.Desktop.Services;

/// <summary>
/// Owns renderer-authored grid query, cursor, and persisted-state requests.
/// The workspace dispatcher delegates these messages and does not interpret
/// their payloads or the coordinator's configuration state.
/// </summary>
public sealed class GridRequestController
{
    internal TableMutationReadBarrier? MutationReads { get; set; }
    private readonly GridStateCoordinator? _coordinator;
    private readonly IWebReplySink _reply;
    private readonly Func<CancellationToken> _sessionToken;
    private readonly WorkspaceSessionEnvelopeFilter? _sessions;

    public GridRequestController(
        GridStateCoordinator? coordinator,
        IWebReplySink reply,
        Func<CancellationToken>? sessionToken = null,
        WorkspaceSessionEnvelopeFilter? sessions = null)
    {
        _coordinator = coordinator;
        _reply = reply ?? throw new ArgumentNullException(nameof(reply));
        _sessionToken = sessionToken ?? (() => CancellationToken.None);
        _sessions = sessions;
    }

    public static bool Handles(string requestType)
        => requestType is
            "table.queryRequested" or
            "table.cursorRequested";

    public Task DispatchAsync(RoutedWebRequest request)
        => request.Type switch
        {
            "table.queryRequested" => QueryAsync(request),
            "table.cursorRequested" => CursorAsync(request),
            _ => RejectAsync(
                request,
                "Grid request type is not supported.",
                "UNKNOWN_TYPE"),
        };

    private Task QueryAsync(RoutedWebRequest request)
    {
        if (_coordinator is null)
        {
            return RejectAsync(
                request,
                "Query requests are not wired in this host configuration.",
                "NOT_CONFIGURED");
        }

        string? table = GetString(request.Payload, "table");
        if (string.IsNullOrEmpty(table))
        {
            return RejectAsync(
                request,
                "table.queryRequested requires a non-empty 'table' payload field.",
                "BAD_PAYLOAD");
        }

        if (!TryGetProperty(request.Payload, "query", out JsonElement query)
            || query.ValueKind != JsonValueKind.Object)
        {
            return RejectAsync(
                request,
                "table.queryRequested requires a canonical query object.",
                "QUERY_INVALID");
        }

        bool includeEditSchema = TryGetProperty(request.Payload, "includeEditSchema", out var include)
            && include.ValueKind == JsonValueKind.True;

        // Uncorrelated renderer queries keep the notify-path transient
        // recovery under the waitable lease; correlated requests stay
        // single-read with exactly one correlated reply.
        return CompleteReadAsync(
            request,
            async token => await _coordinator.RequestQueryAsync(
                table, query, token, notifyRecovery: request.RequestId is null,
                includeEditSchema: includeEditSchema)
                .ConfigureAwait(false),
            "table.datasetReady", "query", correlate: true);
    }

    private async Task CompleteReadAsync(
        RoutedWebRequest request,
        Func<CancellationToken, Task<TablePage?>> read,
        string notificationType,
        string operation,
        bool correlate)
    {
        // The renderer may already have issued a newer query by the time an
        // accepted page or failure drains from the UI notification queue.
        var windowRequestId = GetString(request.Payload, "windowRequestId");
        // Renderer notifications own the same epoch lifetime as correlated reads.
        // Drain must cancel a query while it is still waiting for its debounce.
        WorkspaceRequestEpochLease? lease = null;
        if (_sessions is not null && !_sessions.TryCapture(request.Scope, out lease))
        {
            await RejectAsync(request, "Workspace request belongs to a stale session.", "BAD_WORKSPACE_SCOPE");
            return;
        }
        using (lease)
        using (var lifetime = CancellationTokenSource.CreateLinkedTokenSource(
            _sessionToken(), lease?.CancellationToken ?? CancellationToken.None))
        {
            bool IsCurrent() => !lifetime.IsCancellationRequested
                && (_sessions is null || _sessions.IsCurrent(lease));
            try
            {
                if (request.Type == "table.queryRequested" && MutationReads is not null)
                    await MutationReads.WaitAsync(request, lifetime.Token).ConfigureAwait(false);
                TablePage? page = await read(lifetime.Token).ConfigureAwait(false);
                if (!IsCurrent() || page is null) return;
                if (correlate && request.RequestId is not null)
                    _reply.PostResponse("table.pageLoaded", request.RequestId, page);
                else
                    TableNotificationPresenter.Post(_reply, new TableNotification
                    {
                        Type = notificationType,
                        Page = windowRequestId is null ? page : page with { WindowRequestId = windowRequestId },
                    });
            }
            catch (OperationCanceledException exception) when (
                (correlate && request.RequestId is not null)
                || lifetime.IsCancellationRequested
                || exception.CancellationToken.IsCancellationRequested)
            {
                if (IsCurrent() && correlate && request.RequestId is not null)
                    await RejectAsync(request, "Table query was cancelled.", "QUERY_CANCELLED");
            }
            catch (Exception exception)
            {
                if (!IsCurrent()) return;
                MutationError error = MutationErrorMapper.Map(exception);
                if (correlate && request.RequestId is not null)
                    await RejectAsync(request, error.Message, exception is TableMutationUnconfirmedException
                        ? "WRITE_TERMINAL_UNCONFIRMED" : error.Code ?? "QUERY_FAILED");
                else
                    TableNotificationPresenter.Post(_reply, new TableNotification
                    {
                        Type = "operation.failed",
                        MutationResult = new MutationOutcome(operation, false, error, null),
                    }, windowRequestId);
            }
        }
    }

    private Task CursorAsync(RoutedWebRequest request)
    {
        string? cursor = GetString(request.Payload, "cursor");
        if (_coordinator is null || string.IsNullOrWhiteSpace(cursor))
        {
            return RejectAsync(
                request,
                "table.cursorRequested requires an active query and opaque cursor.",
                _coordinator is null ? "NOT_CONFIGURED" : "QUERY_INVALID");
        }

        // Cursor reads always serve the renderer notification semantics, so
        // they keep the notify-path transient recovery while staying waitable.
        return CompleteReadAsync(
            request,
            token => _coordinator.RequestNextWindowAsync(cursor, token, notifyRecovery: true),
            "table.windowLoaded", "query.cursor", correlate: false);
    }

    private Task RejectAsync(
        RoutedWebRequest request,
        string message,
        string code)
    {
        _reply.PostOperationFailed(request.RequestId, message, code);
        return Task.CompletedTask;
    }

    private static string? GetString(JsonElement payload, string name)
        => TryGetProperty(payload, name, out JsonElement value)
            && value.ValueKind == JsonValueKind.String
                ? value.GetString()
                : null;

    private static bool TryGetProperty(
        JsonElement payload,
        string name,
        out JsonElement value)
    {
        if (payload.ValueKind == JsonValueKind.Object
            && payload.TryGetProperty(name, out value))
        {
            return true;
        }

        value = default;
        return false;
    }
}
