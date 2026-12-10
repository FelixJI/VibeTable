using System.Text.Json;
using VibeTable.Workspace.Diff;

namespace VibeTable.Desktop.Services;

internal sealed partial class PluginSurfaceApi
{
    private readonly Func<WorkspaceDocumentOsAdapter?>? _documents;
    private readonly object _diffGate = new();
    internal TimeProvider DocumentDiffClock { get; set; } = TimeProvider.System;

    private sealed class OwnedDocumentDiff(Guid id, WorkspaceDocumentDiffCoordinator coordinator,
        WorkspaceDocumentBinding binding, string openRequest, DateTimeOffset expires)
    {
        internal Guid Id => id;
        internal WorkspaceDocumentDiffCoordinator Coordinator => coordinator;
        internal WorkspaceDocumentBinding Binding => binding;
        internal string OpenRequest => openRequest;
        internal DateTimeOffset Expires => expires;
        internal CancellationTokenSource Lifetime { get; } = new();
        // Close cancels this managed source. The final reader can still register its linked token.
        internal CancellationToken Closed => Lifetime.Token;
    }

    private async Task<(OwnedDocumentDiff Owner, object Result)> OpenDocumentDiffAsync(
        ProductSidecarGenerationSnapshot generation, PluginSurfaceSession surface, SurfaceState state,
        string requestId, JsonElement parameters, CancellationToken token)
    {
        ExactFile(parameters, "documentId", "historicalRevisionId", "effectiveRevisionId");
        Guid documentId = DiffId(parameters, "documentId");
        Guid historical = DiffId(parameters, "historicalRevisionId");
        Guid effective = DiffId(parameters, "effectiveRevisionId");
        var documents = _documents?.Invoke() ?? throw Error("plugin_api_unsupported");
        var (binding, coordinator) = documents.BindPluginDiff(surface.Context!);
        SweepDocumentDiffs();
        lock (_diffGate)
        {
            if (state.DocumentDiffs.Count + state.DocumentDiffOpens >= 2 ||
                _states.Values.Sum(s => s.DocumentDiffs.Count + s.DocumentDiffOpens) >= 8)
                throw Error("plugin_concurrency_limit");
            state.DocumentDiffOpens++;
        }
        OwnedDocumentDiff? owner = null;
        try
        {
            await AuthorizeDocumentReadAsync(surface, token);
            var compared = await documents.OpenPluginDiffAsync(binding, coordinator, documentId, historical, effective, token);
            if (compared.Session is not { } session)
            {
                token.ThrowIfCancellationRequested();
                throw Error(compared.Failure switch
                {
                    DocumentDiffSessionFailure.Stale => "plugin_session_stale",
                    DocumentDiffSessionFailure.Cancelled => "plugin_cancel_requested",
                    DocumentDiffSessionFailure.Timeout => "plugin_timeout",
                    DocumentDiffSessionFailure.Unsupported or DocumentDiffSessionFailure.ProviderUnavailable => "plugin_api_unsupported",
                    DocumentDiffSessionFailure.InvalidContent => "plugin_capability_invalid",
                    _ => "plugin_request_failed",
                });
            }
            owner = new(session.SessionId, coordinator, binding, requestId, DocumentDiffClock.GetUtcNow().AddMinutes(5));
            await AuthorizeDocumentReadAsync(surface, token);
            UseDocumentDiffOwner(generation, surface, state, owner, token, publish: true);
            var result = new { session.SessionId, documentId, session.HistoricalRevisionId, session.EffectiveRevisionId,
                session.Format, session.Provider, session.Fidelity, session.Summary, session.Coverage, session.Warnings };
            return (owner, result);
        }
        catch
        {
            if (owner is not null)
            {
                if (!ReleaseDocumentDiff(state, owner)) owner.Coordinator.CloseSession(owner.Id);
            }
            throw;
        }
        finally { lock (_diffGate) state.DocumentDiffOpens--; }
    }

    private Task<JsonElement> AuthorizeDocumentReadAsync(PluginSurfaceSession surface, CancellationToken token)
        => CallAsync(surface, "context.read", JsonSerializer.SerializeToElement(new { }), token);

    private async Task<object> ReadDocumentDiffAsync(PluginSurfaceSession surface, OwnedDocumentDiff owner,
        string method, JsonElement parameters, CancellationToken requestToken)
    {
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(requestToken, owner.Closed);
        var token = linked.Token;
        await AuthorizeDocumentReadAsync(surface, token);
        object result;
        if (method == "documentDiff.page")
        {
            DiffFields(parameters, "sessionId", "cursor", "limit");
            string? cursor = null;
            if (parameters.TryGetProperty("cursor", out var cursorValue) && cursorValue.ValueKind != JsonValueKind.Null)
            {
                if (cursorValue.ValueKind != JsonValueKind.String) throw Error("plugin_capability_invalid");
                cursor = cursorValue.GetString();
            }
            int limit = DiffLimit(parameters, "limit", 50, 200);
            var request = new DocumentDiffChangePageRequest(owner.Id, cursor, limit);
            var page = await owner.Coordinator.ReadPageAsync(owner.Binding, request, token);
            if (page.Page is null)
            {
                token.ThrowIfCancellationRequested();
                throw Error(page.Failure switch
                {
                    DocumentDiffPageFailure.InvalidCursor => "plugin_capability_invalid",
                    DocumentDiffPageFailure.Timeout => "plugin_timeout",
                    DocumentDiffPageFailure.Cancelled => "plugin_cancel_requested",
                    _ => "plugin_session_stale",
                });
            }
            result = page.Page;
        }
        else
        {
            DiffFields(parameters, "sessionId", "changeId", "side", "maxCharacters");
            Guid changeId = DiffId(parameters, "changeId");
            if (!parameters.TryGetProperty("side", out var sideValue) || sideValue.ValueKind != JsonValueKind.String ||
                sideValue.GetString() is not ("before" or "after")) throw Error("plugin_capability_invalid");
            string side = sideValue.GetString()!;
            int max = DiffLimit(parameters, "maxCharacters", 4096, 8192);
            result = await owner.Coordinator.ReadChangeContextAsync(owner.Binding, owner.Id, changeId, side == "before", max, token);
        }
        await AuthorizeDocumentReadAsync(surface, token);
        return result;
    }

    private static Guid DiffId(JsonElement parameters, string key) =>
        parameters.ValueKind == JsonValueKind.Object && parameters.TryGetProperty(key, out var property) &&
        property.ValueKind == JsonValueKind.String && property.TryGetGuid(out Guid id) && id != Guid.Empty
            ? id : throw Error("plugin_capability_invalid");

    private static int DiffLimit(JsonElement parameters, string key, int fallback, int max)
    {
        if (!parameters.TryGetProperty(key, out var value)) return fallback;
        return value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out int number) && number >= 1 && number <= max
            ? number : throw Error("plugin_capability_invalid");
    }

    private static void DiffFields(JsonElement parameters, params string[] permitted)
    {
        if (parameters.ValueKind != JsonValueKind.Object) throw Error("plugin_capability_invalid");
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var property in parameters.EnumerateObject())
            if (!permitted.Contains(property.Name, StringComparer.Ordinal) || !seen.Add(property.Name))
                throw Error("plugin_capability_invalid");
    }

    private OwnedDocumentDiff RequireDocumentDiff(SurfaceState state, Guid id)
    {
        if (!state.DocumentDiffs.TryGetValue(id, out var owner)) throw Error("plugin_session_stale");
        if (owner.Expires > DocumentDiffClock.GetUtcNow() && owner.Coordinator.HasSession(id)) return owner;
        ReleaseDocumentDiff(state, owner);
        throw Error("plugin_session_stale");
    }

    private void UseDocumentDiffOwner(ProductSidecarGenerationSnapshot generation, PluginSurfaceSession surface,
        SurfaceState state, OwnedDocumentDiff owner, CancellationToken token, bool publish = false)
    {
        if (!generation.TryUseCurrent(() => _surfaces.TryUseCurrent(surface, () =>
        {
            lock (_diffGate)
            {
                token.ThrowIfCancellationRequested();
                if (owner.Expires <= DocumentDiffClock.GetUtcNow() || !owner.Coordinator.HasSession(owner.Id) ||
                    state.Lifetime.IsCancellationRequested) return false;
                return publish ? state.DocumentDiffs.TryAdd(owner.Id, owner) :
                    state.DocumentDiffs.TryGetValue(owner.Id, out var current) && ReferenceEquals(owner, current);
            }
        }))) throw Error("plugin_session_stale");
    }

    private bool ReleaseDocumentDiff(SurfaceState state, OwnedDocumentDiff owner)
    {
        lock (_diffGate)
            if (!state.DocumentDiffs.TryRemove(owner.Id, out _)) return false;
        owner.Lifetime.Cancel();
        owner.Coordinator.CloseSession(owner.Id);
        return true;
    }

    private void SweepDocumentDiffs()
    {
        foreach (var state in _states.Values)
            foreach (var owner in state.DocumentDiffs.Values)
                if (owner.Expires <= DocumentDiffClock.GetUtcNow() || !owner.Coordinator.HasSession(owner.Id))
                    ReleaseDocumentDiff(state, owner);
    }
}
