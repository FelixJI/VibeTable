using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Text.Json;

namespace VibeTable.Desktop.Services;

internal sealed partial class PluginSurfaceApi
{
    private readonly PluginServiceVault? _serviceVault;
    private readonly object _networkGate = new();
    private readonly Dictionary<string, (SurfaceState Owner, ProductSidecarGenerationSnapshot Generation, PluginServiceHttpExchange Exchange)> _network = [];

    private static string ServiceText(JsonElement parameters, string key)
    {
        if (!parameters.TryGetProperty(key, out var value) || value.ValueKind != JsonValueKind.String)
            throw Error("plugin_capability_invalid");
        return value.GetString()!;
    }

    private Task<JsonElement> AuthorizeServiceAsync(PluginSurfaceSession surface, CancellationToken token)
        => CallAsync(surface, "context.read", JsonSerializer.SerializeToElement(new { }), token);

    private void UseServiceOwner(ProductSidecarGenerationSnapshot generation, PluginSurfaceSession surface,
        SurfaceState state, CancellationToken token, Action action)
    {
        if (!generation.TryUseCurrent(() => _surfaces.TryUseCurrent(surface, () =>
        {
            token.ThrowIfCancellationRequested();
            if (state.Lifetime.IsCancellationRequested || !_states.TryGetValue(surface.SurfaceToken, out var current) ||
                !ReferenceEquals(current, state)) return false;
            action();
            return true;
        }))) throw Error("plugin_session_stale");
    }

    private async Task<object> ManageServiceAsync(ProductSidecarGenerationSnapshot generation,
        PluginSurfaceSession surface, SurfaceState state, string method, JsonElement args, CancellationToken token)
    {
        var vault = _serviceVault ?? throw Error("plugin_api_unsupported");
        void UseCurrent(Action action) => UseServiceOwner(generation, surface, state, token, action);
        await AuthorizeServiceAsync(surface, token);
        if (method == "services.configure")
        {
            DiffFields(args, "name", "origin");
            string origin = PluginServiceVault.CanonicalOrigin(ServiceText(args, "origin"));
            if (PluginServiceHttpExchange.IsSidecar(new Uri(origin), generation.Context.Origin))
                throw Error("plugin_capability_invalid");
            return await vault.ConfigureAsync(surface, ServiceText(args, "name"), origin,
                ct => AuthorizeServiceAsync(surface, ct), UseCurrent, token);
        }
        if (method == "secrets.set")
        {
            DiffFields(args, "serviceId", "name", "value");
            return new { secretRef = vault.SetSecret(surface, ServiceText(args, "serviceId"),
                ServiceText(args, "name"), ServiceText(args, "value"), UseCurrent) };
        }
        DiffFields(args, "serviceId", "secretRef");
        vault.DeleteSecret(surface, ServiceText(args, "serviceId"), ServiceText(args, "secretRef"), UseCurrent);
        return new { deleted = true };
    }

    private PluginServiceHttpExchange OpenNetwork(ProductSidecarGenerationSnapshot generation, PluginSurfaceSession surface,
        SurfaceState state, string requestId, JsonElement args, int timeoutMs, long started, CancellationToken token)
    {
        var vault = _serviceVault ?? throw Error("plugin_api_unsupported");
        DiffFields(args, "serviceId", "url", "method", "headers", "timeoutMs");
        string serviceId = ServiceText(args, "serviceId");
        string origin = vault.ResolveOrigin(surface, serviceId);
        args.TryGetProperty("headers", out var headers);
        var exchange = new PluginServiceHttpExchange(requestId, serviceId, origin, ServiceText(args, "url"),
            ServiceText(args, "method"), headers, timeoutMs, generation.Context.Origin, generation.Context.SessionHeaderName, started);
        try
        {
            UseServiceOwner(generation, surface, state, token, () =>
            {
                lock (_networkGate)
                {
                    if (_network.Count >= 8 || _network.Values.Count(p => p.Owner == state) >= 2)
                        throw Error("plugin_concurrency_limit");
                    var remaining = exchange.Timeout - Stopwatch.GetElapsedTime(started);
                    if (remaining <= TimeSpan.Zero) throw Error("plugin_timeout");
                    exchange.Timer = new Timer(_ => StopNetwork(state, exchange.Id, "plugin_timeout"), null, remaining, Timeout.InfiniteTimeSpan);
                    exchange.Busy = true;
                    _network.Add(exchange.Id, (state, generation, exchange));
                }
            });
            return exchange;
        }
        catch { exchange.Dispose(); throw; }
    }

    private PluginServiceHttpExchange EnterNetwork(ProductSidecarGenerationSnapshot generation, SurfaceState state, string id)
    {
        lock (_networkGate)
        {
            if (!_network.TryGetValue(id, out var entry) || entry.Owner != state)
                throw Error(state.NetworkTimeouts.Contains(id) ? "plugin_timeout" : "plugin_session_stale");
            if (!entry.Generation.Matches(generation))
            {
                StopNetwork(state, id, "plugin_session_stale");
                throw Error("plugin_session_stale");
            }
            if (entry.Exchange.StopCode is { } stopped) throw Error(stopped);
            if (entry.Exchange.Busy) throw Error("plugin_concurrency_limit");
            if (entry.Exchange.Expired)
            {
                StopNetwork(state, id, "plugin_timeout");
                throw Error("plugin_timeout");
            }
            entry.Exchange.Busy = true;
            return entry.Exchange;
        }
    }

    private static void CheckExchange(PluginServiceHttpExchange exchange)
    {
        if (exchange.StopCode is { } code) throw Error(code);
        if (exchange.Expired) throw Error("plugin_timeout");
    }

    private void StopNetwork(SurfaceState state, string id, string code)
    {
        lock (_networkGate)
        {
            if (!_network.TryGetValue(id, out var entry) || entry.Owner != state || entry.Exchange.StopCode is not null) return;
            var exchange = entry.Exchange;
            exchange.StopCode = code;
            if (code == "plugin_timeout")
            {
                state.NetworkTimeouts.Enqueue(id);
                if (state.NetworkTimeouts.Count > 16) state.NetworkTimeouts.Dequeue();
            }
            exchange.Timer?.Dispose();
            // CancelAsync signals immediately and executes callbacks outside the owner locks.
            // Keep the slot until both transport callbacks and the wire operation have unwound.
            TrackCleanup(FinishNetworkStopAsync(exchange, exchange.CancelAsync()));
        }
    }

    private async Task FinishNetworkStopAsync(PluginServiceHttpExchange exchange, Task cancelled)
    {
        try { await cancelled.ConfigureAwait(false); }
        finally
        {
            lock (_networkGate)
            {
                exchange.CancellationFinished = true;
                ReleaseStoppedNetwork(exchange);
            }
        }
    }

    // Requires _networkGate.
    private void ReleaseStoppedNetwork(PluginServiceHttpExchange exchange)
    {
        if (exchange.CancellationFinished && !exchange.Busy && _network.Remove(exchange.Id)) exchange.Dispose();
    }

    private void StopNetworkForSurface(SurfaceState state, string? openRequest = null)
    {
        lock (_networkGate)
        {
            var ids = _network.Values.Where(p => p.Owner == state && (openRequest is null || p.Exchange.OpenRequest == openRequest))
                .Select(p => p.Exchange.Id).ToArray();
            foreach (string id in ids)
                StopNetwork(state, id, openRequest is null ? "plugin_session_stale" : "plugin_cancel_requested");
        }
    }

    private void LeaveNetwork(PluginServiceHttpExchange exchange)
    {
        lock (_networkGate)
        {
            exchange.Busy = false;
            ReleaseStoppedNetwork(exchange);
        }
    }

    private async Task<(object Result, bool Done)> UseNetworkAsync(ProductSidecarGenerationSnapshot generation,
        PluginSurfaceSession surface, SurfaceState state, PluginServiceHttpExchange exchange,
        string method, JsonElement args, CancellationToken token)
    {
        var vault = _serviceVault ?? throw Error("plugin_api_unsupported");
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(token, exchange.Lifetime);
        void UseCurrent(Action action) => UseServiceOwner(generation, surface, state, linked.Token, () =>
        {
            lock (_networkGate) { CheckExchange(exchange); action(); }
        });
        try
        {
            await AuthorizeServiceAsync(surface, linked.Token);
            UseCurrent(() => { });
            if (method == "network.write")
            {
                DiffFields(args, "requestId", "data");
                exchange.Write(args.GetProperty("data"));
                return (new { accepted = true }, false);
            }
            if (method == "network.send")
            {
                var response = await exchange.SendAsync(reference => vault.ResolveSecret(surface, exchange.ServiceId, reference),
                    UseCurrent, linked.Token);
                await AuthorizeServiceAsync(surface, linked.Token);
                return (response, false);
            }
            var (data, done) = await exchange.ReadAsync(linked.Token);
            await AuthorizeServiceAsync(surface, linked.Token);
            return (new { data, done }, done);
        }
        catch (HttpRequestException ex) when (ex.GetBaseException() is PluginSurfacePolicyException policy)
        { throw Error(policy.Code); }
        catch (Exception ex) when (ex is HttpRequestException or IOException)
        { linked.Token.ThrowIfCancellationRequested(); throw Error("plugin_request_failed"); }
    }
}
