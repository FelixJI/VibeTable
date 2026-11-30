using System;
using System.Diagnostics;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using VibeTable.Contracts;
using VibeTable.Infrastructure.Diagnostics;
using VibeTable.Infrastructure.Rpc;

namespace VibeTable.Desktop.Services;

/// <summary>
/// Maps the closed WebView plugin message set to aggregate RPC use cases.
/// Surface messages terminate here and never become arbitrary Python calls.
/// </summary>
public sealed class PluginRequestDispatcher : IDisposable
{
    public const string HostManagedSource = "host-managed";

    private static readonly JsonSerializerOptions JsonOptions =
        new(JsonSerializerDefaults.Web);

    private readonly IWebReplySink _reply;
    private readonly PluginSurfaceSessionManager _surfaces;
    private readonly IPluginPackageSourcePicker _packagePicker;
    private readonly PluginWebViewResourceHost _resourceHost;
    private readonly IGitHubPluginPackageSource? _githubSource;
    private readonly Action<string>? _diagnosticTrace;
    private readonly Func<PluginProjectContext?> _projectContext;
    private readonly Func<string, JsonElement, CancellationToken, Task<JsonElement>>? _sharedRpc;
    private readonly Func<WorkspaceWireScope, string, JsonElement, CancellationToken, Task<JsonElement>>? _fieldProtectionRpc;
    private readonly Func<string, string?>? _packageCacheRoot;
    private readonly Func<CancellationToken, Task>? _ensureGateway;
    private readonly object _gatewayGate = new();
    // Orders local resource projection only; PocketBase remains the authority.
    private readonly object _catalogProjectionGate = new();
    private long _catalogProjectionGeneration;
    private PluginProjectContext? _prewarmPausedContext;
    private readonly HostInstallPlanLeaseRegistry _installLeases;
    private readonly HostPluginTaskRegistry _taskRegistry;
    private readonly ProductAuthorityEpoch _authority;
    private readonly bool _ownsAuthority;
    private readonly Func<PluginProjectContext, Func<Func<bool>, bool>>? _sharedReadEmitGate;
    private readonly TimeSpan _remoteInspectBudget;
    private IPluginRpcGateway? _gateway;
    private Action? _gatewayTerminatedHandler;
    // Cancellation handle of the attached Python transport, guarded by
    // _gatewayGate. A Python-only exit or a same-Go-epoch replacement retires
    // only the gateway, not the shared authority epoch, so this is the token
    // that stops their in-flight remote downloads. It carries no timer and is
    // never disposed: a concurrent inspection may still be linking to it.
    private CancellationTokenSource? _gatewayLifetime;
    // Cancellation handle of the sealed renderer's remote inspections. A
    // renderer-only recovery swaps and cancels it: the in-flight downloads
    // belong to a renderer that can no longer receive their plans, while the
    // Go epoch, the Python transport and business tasks stay alive. Like the
    // gateway handle it is never disposed.
    private CancellationTokenSource _rendererLifetime = new();
    private bool _disposed;

    public PluginRequestDispatcher(
        IWebReplySink reply,
        PluginSurfaceSessionManager surfaces,
        IPluginPackageSourcePicker packagePicker,
        PluginWebViewResourceHost resourceHost,
        Func<PluginProjectContext?>? projectContext = null,
        ProductAuthorityEpoch? authority = null,
        Func<string, JsonElement, CancellationToken, Task<JsonElement>>? sharedRpc = null,
        Func<string, string?>? packageCacheRoot = null,
        Func<CancellationToken, Task>? ensureGateway = null)
        : this(
            reply,
            surfaces,
            packagePicker,
            resourceHost,
            null,
            null,
            projectContext,
            authority,
            sharedRpc,
            packageCacheRoot,
            ensureGateway)
    {
    }

    internal PluginRequestDispatcher(
        IWebReplySink reply,
        PluginSurfaceSessionManager surfaces,
        IPluginPackageSourcePicker packagePicker,
        PluginWebViewResourceHost resourceHost,
        IGitHubPluginPackageSource? githubSource,
        Action<string>? diagnosticTrace = null,
        Func<PluginProjectContext?>? projectContext = null,
        ProductAuthorityEpoch? authority = null,
        Func<string, JsonElement, CancellationToken, Task<JsonElement>>? sharedRpc = null,
        Func<string, string?>? packageCacheRoot = null,
        Func<CancellationToken, Task>? ensureGateway = null,
        Func<PluginProjectContext, Func<Func<bool>, bool>>? sharedReadEmitGate = null,
        Func<WorkspaceWireScope, string, JsonElement, CancellationToken, Task<JsonElement>>? fieldProtectionRpc = null,
        TimeSpan? remoteInspectBudget = null)
    {
        _reply = reply ?? throw new ArgumentNullException(nameof(reply));
        _surfaces = surfaces ?? throw new ArgumentNullException(nameof(surfaces));
        _packagePicker = packagePicker ?? throw new ArgumentNullException(nameof(packagePicker));
        _resourceHost = resourceHost ?? throw new ArgumentNullException(nameof(resourceHost));
        _githubSource = githubSource;
        _diagnosticTrace = diagnosticTrace;
        _projectContext = projectContext ?? (() => null);
        _sharedRpc = sharedRpc;
        _fieldProtectionRpc = fieldProtectionRpc;
        _packageCacheRoot = packageCacheRoot;
        _ensureGateway = ensureGateway;
        _authority = authority ?? new ProductAuthorityEpoch();
        _ownsAuthority = authority is null;
        _sharedReadEmitGate = sharedReadEmitGate;
        _remoteInspectBudget = remoteInspectBudget ?? RemoteInspectBudget;
        _installLeases = new HostInstallPlanLeaseRegistry(_authority);
        _taskRegistry = new HostPluginTaskRegistry(_authority);
    }

    public event Action<PluginSurfaceEvent>? SurfaceEventReceived;
    internal HostPluginTaskRegistry Tasks => _taskRegistry;

    /// <summary>
    /// Wall-clock budget for one native remote inspection: metadata and
    /// package download, backend inspection and lease admission. Expiry
    /// releases the cache and reports <c>PLUGIN_INSTALL_INSPECT_TIMEOUT</c>;
    /// the renderer waits slightly longer so a slow but healthy network never
    /// loses the admitted plan id.
    /// </summary>
    internal static readonly TimeSpan RemoteInspectBudget = TimeSpan.FromSeconds(120);

    public static bool Handles(string requestType) =>
        requestType.StartsWith("plugin.", StringComparison.Ordinal);

    public bool HasGateway
    {
        get { lock (_gatewayGate) return _gateway is not null; }
    }

    public void SetGateway(IPluginRpcGateway gateway)
    {
        PluginProjectContext? context = _projectContext();
        _authority.Transition(context);
        SetGatewayAfterAuthorityTransition(gateway, context);
    }

    internal void SetGatewayAfterAuthorityTransition(
        IPluginRpcGateway gateway,
        PluginProjectContext? context)
    {
        ArgumentNullException.ThrowIfNull(gateway);
        DetachGateway();
        lock (_gatewayGate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            _gateway = gateway;
            _gatewayLifetime = new CancellationTokenSource();
            _gatewayTerminatedHandler = () => OnGatewayTerminated(gateway);
            gateway.Terminated += _gatewayTerminatedHandler;
        }
        ReleaseLeases(_installLeases.SetGatewayAfterAuthorityTransition(gateway, context));
    }

    public void ClearGateway(IPluginRpcGateway gateway)
    {
        ArgumentNullException.ThrowIfNull(gateway);
        _authority.Transition(null);
        ClearGatewayAfterAuthorityTransition(gateway);
    }

    internal void ClearGatewayAfterAuthorityTransition(IPluginRpcGateway gateway)
    {
        ArgumentNullException.ThrowIfNull(gateway);
        DetachGateway(gateway);
    }

    public void SetProjectContext(PluginProjectContext? context)
    {
        _authority.Transition(context);
        SetProjectContextAfterAuthorityTransition(context);
    }

    /// <summary>
    /// Updates the workspace-open identity used for task history visibility.
    /// The admission authority is deliberately unaffected: a Python client
    /// loss must keep settled terminal states queryable for the same
    /// workspace instead of hiding them as unknown tasks.
    /// </summary>
    public void SetWorkspaceContext(PluginProjectContext? context)
        => _taskRegistry.SetWorkspaceContext(context);

    /// <summary>Retires the sealed renderer's surfaces and leaves its workspace session on manual opens.</summary>
    internal void RetireRendererSurfacesForRecovery()
    {
        PluginProjectContext? context = _projectContext();
        lock (_catalogProjectionGate)
        {
            ++_catalogProjectionGeneration;
            _prewarmPausedContext = context;
        }
        _resourceHost.CloseAllSurfaces();
        // The renderer that asked for remote inspections is gone: cancel their
        // in-flight downloads, then release the remote packages behind
        // admitted plans. The Go epoch, the Python transport and business
        // tasks are deliberately untouched. The handle is cancelled before the
        // drain and admission re-checks it under the registry lock, so no
        // remote plan outlives this recovery.
        CancellationTokenSource rendererLifetime;
        lock (_gatewayGate)
        {
            rendererLifetime = _rendererLifetime;
            _rendererLifetime = new CancellationTokenSource();
        }
        rendererLifetime.Cancel();
        ReleaseLeases(_installLeases.RetirePlansWithDownloads());
    }

    internal void SetProjectContextAfterAuthorityTransition(PluginProjectContext? context)
    {
        AdvanceCatalogProjection();
        ReleaseLeases(_installLeases.SetContextAfterAuthorityTransition(context));
        _taskRegistry.RetireContext();
    }

    public void InvalidateProjectContext() => SetProjectContext(null);

    public void Dispatch(RoutedWebRequest request)
        => _ = DispatchAsync(request);

    public async Task DispatchAsync(
        RoutedWebRequest request,
        CancellationToken token = default)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        ArgumentNullException.ThrowIfNull(request);
        RemoteInspectionScope? remoteScope = null;
        try
        {
            string? protectionMethod = request.Type switch
            {
                "plugin.protection.list" => "plugin.fieldProtection.list",
                "plugin.protection.describe" => "plugin.fieldProtection.describe",
                "plugin.protection.enable" => "plugin.fieldProtection.enable",
                "plugin.protection.release" => "plugin.fieldProtection.release",
                _ => null,
            };
            if (protectionMethod is not null)
            {
                await DispatchFieldProtectionAsync(request, protectionMethod, token).ConfigureAwait(false);
                return;
            }
            string? sharedMethod = request.Type switch
            {
                "plugin.catalog.list" => "plugin.listCatalog",
                "plugin.audit.list" => "plugin.listAudit",
                "plugin.audit.page" => "plugin.listAuditPage",
                "plugin.cleanup.listPending" => "plugin.listPendingCleanup",
                _ => null,
            };
            if (sharedMethod is not null)
            {
                PluginProjectContext? context = _projectContext();
                if (context is null) throw new PluginDispatchException("PLUGIN_NOT_READY", "Plugin project context is unavailable.");
                Func<Func<bool>, bool>? emitGate = GateSharedReadTerminal(request.Type, context);
                if (sharedMethod == "plugin.listCatalog")
                {
                    if (Read<PluginCatalogListParams>(request.Payload).ProjectKey != context.ProjectKey) throw StaleTask();
                    bool PublishTaskHistory()
                    {
                        if (context != _projectContext()) return false;
                        foreach (var receipt in _taskRegistry.ProjectHistory(context))
                            _reply.TryPostResponse("plugin.task.changed", requestId: null, receipt, emitGate);
                        return true;
                    }
                    // The renderer establishes its workspace store before this
                    // bootstrap read. Replay before requiring either backend:
                    // recovery receipts remain useful when catalog loading fails.
                    if (!(emitGate?.Invoke(PublishTaskHistory) ?? PublishTaskHistory())) return;
                }
                Func<string, JsonElement, CancellationToken, Task<JsonElement>> sharedRpc = _sharedRpc
                    ?? throw new PluginDispatchException(
                        "PLUGIN_NOT_READY", "Plugin catalog is not available for the current project.");
                // The three shared reads settle through the workspace session
                // emission gate: the gate runs the actual reply commit under
                // the session publication lock, so a scope retired by a close
                // or epoch rotation can never emit a late terminal while the
                // renderer has already settled the request locally. Enable
                // transitions use the Host-only execution path below. Without a
                // production gate (standalone construction) the sink's
                // synchronous default commits exactly as before.
                long catalogGeneration = CaptureCatalogProjection();
                JsonElement shared;
                object projected = null!;
                try
                {
                    shared = await sharedRpc(sharedMethod, request.Payload, token).ConfigureAwait(false);
                    // Ungated paths (standalone/public construction) keep the
                    // original stale reply for a rotated context; gated reads
                    // rely on the session emission gate instead.
                    if (context != _projectContext() && emitGate is null) throw StaleTask();
                    PluginProjectContext? projectionContext = _projectContext();
                    PluginRuntimeSnapshot[]? snapshots = sharedMethod == "plugin.listCatalog"
                        ? shared.Deserialize<PluginRuntimeSnapshot[]>(JsonOptions) ?? throw new JsonException("Invalid plugin catalog.") : null;
                    string? cacheRoot = _packageCacheRoot?.Invoke(context.ProjectKey);
                    bool ProjectCurrentCatalog()
                    {
                        lock (_catalogProjectionGate)
                        {
                            bool current = catalogGeneration == _catalogProjectionGeneration && context == projectionContext;
                            if (snapshots is not null && !current)
                                throw new PluginDispatchException("PLUGIN_REQUEST_CANCELLED", "Plugin catalog read was superseded.");
                            if (snapshots is not null)
                            {
                                var retained = snapshots.Select(item => item.PluginId).ToHashSet(StringComparer.Ordinal);
                                _resourceHost.RetireAbsentInstallations(context.ProjectKey, retained);
                                foreach (var key in _nativePlugins.Keys.Where(key => key.Item1 == context.ProjectKey && !retained.Contains(key.Item2)))
                                    _nativePlugins.TryRemove(key, out _);
                            }
                            projected = snapshots is not null
                                ? snapshots.Select(item => ProjectSnapshot(item, projectionContext, cacheRoot)).ToArray()
                                : shared;
                            return true;
                        }
                    }
                    // The publication gate precedes the projection lock. No
                    // session/cache callback or network await runs in that lock.
                    if (snapshots is not null && emitGate is not null)
                    {
                        if (!emitGate(ProjectCurrentCatalog)) return;
                    }
                    else ProjectCurrentCatalog();
                }
                catch (Exception ex) when (emitGate is not null)
                {
                    // Every shared-read failure — RPC, cancellation, JSON and
                    // projection included — maps to its original code but only
                    // commits through the emission gate.
                    PostSharedReadFailure(request, ex, token, emitGate);
                    return;
                }
                _reply.TryPostResponse(request.Type, request.RequestId, projected, emitGate);
                return;
            }
            if (string.Equals(request.Type, "plugin.surface.event", StringComparison.Ordinal))
            {
                DispatchSurfaceEvent(request);
                return;
            }
            // Host-owned task lifecycle reads/writes never require a live
            // Python client: the registry answers from workspace-owned state
            // so a lost backend cannot leave a task permanently running.
            if (string.Equals(request.Type, "plugin.task.get", StringComparison.Ordinal)
                || string.Equals(request.Type, "plugin.task.cancel", StringComparison.Ordinal)
                || string.Equals(request.Type, "plugin.interaction.resolve", StringComparison.Ordinal)
                || string.Equals(request.Type, "plugin.install.cancel", StringComparison.Ordinal))
            {
                object ownedResult = request.Type switch
                {
                    "plugin.task.get" => GetTask(Read<PluginTaskParams>(request.Payload)),
                    "plugin.task.cancel" => await CancelTaskAsync(
                        Read<PluginTaskParams>(request.Payload), token).ConfigureAwait(false),
                    "plugin.interaction.resolve" => await ResolveInteractionAsync(
                        Read<PluginResolveInteractionParams>(request.Payload), token).ConfigureAwait(false),
                    _ => CancelInstall(
                        Read<PluginInstallCancelParams>(request.Payload)),
                };
                _reply.PostResponse(request.Type, request.RequestId, ownedResult);
                return;
            }
            if (request.Type is not ("plugin.install.inspect" or "plugin.install.github.inspect"
                or "plugin.install.commit" or "plugin.lifecycle.upgrade"
                or "plugin.lifecycle.setEnabled"
                or "plugin.lifecycle.rollback" or "plugin.lifecycle.uninstall"
                or "plugin.action.describe" or "plugin.action.start"))
                throw new PluginDispatchException("UNKNOWN_TYPE", $"Unhandled plugin request type '{request.Type}'.");
            if (request.Type == "plugin.action.start") throw RetiredExecution();
            if (request.Type == "plugin.action.describe")
            {
                var describe = Read<PluginDescribeActionParams>(request.Payload);
                bool native = _nativePlugins.TryGetValue((describe.ProjectKey, describe.PluginId), out var actions);
                if (native)
                {
                    var action = actions!.Declared.FirstOrDefault(action => action.ActionId == describe.ActionId);
                    if (action is null) throw new PluginDispatchException("PLUGIN_ACTION_NOT_FOUND", "Plugin action is not declared.");
                    if (_projectContext()?.ProjectKey != describe.ProjectKey || describe.Context.ProjectKey != describe.ProjectKey) throw StaleTask();
                    if (action.Invocation != "manual")
                    {
                        _reply.PostResponse(request.Type, request.RequestId, new PluginRuntimeActionAvailability(false, ["manual_invocation_required"]));
                        return;
                    }
                    if (!actions.Available.Contains(describe.ActionId))
                    {
                        _reply.PostResponse(request.Type, request.RequestId, new PluginRuntimeActionAvailability(false, ["plugin_surface_unavailable"]));
                        return;
                    }
                    string? selection = action.Requires.ValueKind == JsonValueKind.Object
                        && action.Requires.TryGetProperty("selection", out var required) && required.ValueKind == JsonValueKind.String ? required.GetString() : null;
                    string? reason = selection switch
                    {
                        "one-or-more" when describe.Context.SelectedKeys.Count == 0 => "selection_required",
                        "exactly-one" when describe.Context.SelectedKeys.Count != 1 => "single_selection_required",
                        _ => null,
                    };
                    if (reason is not null)
                    {
                        _reply.PostResponse(request.Type, request.RequestId, new PluginRuntimeActionAvailability(false, [reason]));
                        return;
                    }
                    // The click names the session it confirmed (renderer intent): the Host promotes that session and no other,
                    // so a session the catalog issued later for the same application is never promoted by an older click.
                    // Without a token (panel actions, legacy applications) the describe binds the foreground sessions only:
                    // a pre-warmed surface is never promoted by key.
                    if (!string.IsNullOrEmpty(describe.SurfaceToken))
                    {
                        if (!_surfaces.TryPromote(describe.SurfaceToken, describe.ProjectKey, describe.PluginId, describe.ActionId, describe.Context))
                        {
                            _reply.PostResponse(request.Type, request.RequestId, new PluginRuntimeActionAvailability(false, ["plugin_surface_unavailable"]));
                            return;
                        }
                    }
                    else _surfaces.BindActiveCollection(describe.ProjectKey, describe.PluginId, describe.ActionId, describe.Context);
                    _reply.PostResponse(request.Type, request.RequestId, new PluginRuntimeActionAvailability(true, []));
                    return;
                }
                throw RetiredExecution();
            }
            // One remote inspection budget starts before the cold-start
            // ensure: gateway start-up, download, backend inspection and
            // admission share the same window, so the renderer's slightly
            // longer wait never expires first. The renderer handle is taken
            // now, so a recovery during start-up still retires this request.
            if (request.Type == "plugin.install.github.inspect")
            {
                remoteScope = BeginRemoteInspection(token);
            }
            if (_ensureGateway is not null)
            {
                PluginProjectContext? context = _projectContext();
                if (context is null) throw new PluginDispatchException("PLUGIN_NOT_READY", "Plugin project context is unavailable.");
                Task startup = _ensureGateway(remoteScope?.Token ?? token);
                await (remoteScope is null ? startup : startup.WaitAsync(remoteScope.Token)).ConfigureAwait(false);
                if (context != _projectContext()) throw StaleTask();
            }
            IPluginRpcGateway? gateway = CaptureGatewayOrNull();
            if (gateway is null)
            {
                _reply.PostOperationFailed(
                    request.RequestId,
                    "Plugin services are not available for the current project.",
                    "PLUGIN_NOT_READY");
                return;
            }
            if (string.Equals(request.Type, "plugin.install.commit", StringComparison.Ordinal))
            {
                await CommitInstallAsync(
                    request,
                    Read<PluginCommitInstallParams>(request.Payload),
                    token).ConfigureAwait(false);
                return;
            }
            if (string.Equals(request.Type, "plugin.lifecycle.upgrade", StringComparison.Ordinal))
            {
                await UpgradeAsync(
                    request,
                    Read<PluginUpgradeParams>(request.Payload),
                    token).ConfigureAwait(false);
                return;
            }

            object result = request.Type switch
            {
                "plugin.lifecycle.setEnabled" => await SetEnabledExecutionAsync(
                    gateway, Read<PluginSetEnabledParams>(request.Payload), token).ConfigureAwait(false),
                "plugin.install.inspect" => await InspectInstallAsync(
                    Read<PluginInspectInstallParams>(request.Payload), token).ConfigureAwait(false),
                "plugin.install.github.inspect" => await InspectGitHubInstallAsync(
                    Read<PluginGitHubInspectParams>(request.Payload), remoteScope!).ConfigureAwait(false),
                "plugin.lifecycle.rollback" => await RollbackAsync(
                    gateway, Read<PluginRollbackParams>(request.Payload), token).ConfigureAwait(false),
                "plugin.lifecycle.uninstall" => await UninstallAsync(
                    Read<PluginUninstallParams>(request.Payload), token).ConfigureAwait(false),
                _ => throw new PluginDispatchException(
                    "UNKNOWN_TYPE", $"Unhandled plugin request type '{request.Type}'."),
            };
            // The Web HostBridge resolves a pending request by requestId. The
            // response deliberately reuses the fixed use-case type.
            _reply.PostResponse(request.Type, request.RequestId, result);
        }
        catch (JsonException)
        {
            _reply.PostOperationFailed(
                request.RequestId,
                "Plugin request payload is invalid.",
                "BAD_PAYLOAD");
        }
        catch (PluginDispatchException ex)
        {
            _reply.PostOperationFailed(request.RequestId, ex.Message, ex.Code);
        }
        catch (GitHubPluginSourceException ex)
        {
            _reply.PostOperationFailed(request.RequestId, ex.Message, ex.Code);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            _reply.PostOperationFailed(
                request.RequestId,
                "Plugin request was cancelled.",
                "PLUGIN_REQUEST_CANCELLED");
        }
        catch (OperationCanceledException) when (remoteScope is { RendererRetired: true })
        {
            // Renderer-only recovery while the gateway was still starting.
            _reply.PostOperationFailed(
                request.RequestId,
                "Plugin install plan is stale for the current project session.",
                "PLUGIN_INSTALL_PLAN_STALE");
        }
        catch (OperationCanceledException) when (remoteScope?.Token.IsCancellationRequested == true)
        {
            // The budget expired during gateway start-up, before any download.
            _reply.PostOperationFailed(
                request.RequestId,
                $"远程插件服务启动超过 {_remoteInspectBudget.TotalSeconds:0} 秒预算，请稍后重试。",
                "PLUGIN_INSTALL_INSPECT_TIMEOUT");
        }
        catch (Exception ex)
        {
            SafeTrace(() => Trace.TraceError(DiagnosticEvent.Failure(
                    "VibeTable.Desktop.PluginRequestDispatcher",
                    request.Type,
                    ex.GetType().Name)));
            SafeDiagnosticTrace(
                $"Plugin request failed; type={request.Type}; " +
                $"exception={ex.GetType().Name}");
            _reply.PostOperationFailed(
                request.RequestId,
                "Plugin operation failed.",
                "PLUGIN_OPERATION_FAILED");
        }
        finally
        {
            remoteScope?.Dispose();
        }
    }

    public void Dispose()
    {
        lock (_gatewayGate)
        {
            if (_disposed) return;
            _disposed = true;
        }
        DetachGateway();
        _githubSource?.Dispose();
        _surfaces.CloseAll();
        if (_ownsAuthority) _authority.Dispose();
    }

    private async Task DispatchFieldProtectionAsync(RoutedWebRequest request, string method, CancellationToken token)
    {
        PluginProjectContext? context = _projectContext();
        if (context is null || request.Scope is not { } scope
            || context.ProjectKey != $"local:{scope.WorkspaceId:N}"
            || context.SessionGeneration != scope.SessionEpoch
            || request.Payload.ValueKind != JsonValueKind.Object
            || !request.Payload.TryGetProperty("projectKey", out var projectKey)
            || projectKey.ValueKind != JsonValueKind.String || projectKey.GetString() != context.ProjectKey)
            throw StaleTask();
        if (_fieldProtectionRpc is null)
            throw new PluginDispatchException("PLUGIN_NOT_READY", "Field protection is unavailable for this workspace.");

        Func<Func<bool>, bool>? emitGate = GateSharedReadTerminal(request.Type, context);
        try
        {
            JsonElement result = await _fieldProtectionRpc(scope, method, request.Payload, token).ConfigureAwait(false);
            if (emitGate is null && context != _projectContext()) throw StaleTask();
            _reply.TryPostResponse(request.Type, request.RequestId, result, emitGate);
        }
        catch (Exception ex) when (emitGate is not null)
        {
            PostSharedReadFailure(request, ex, token, emitGate);
        }
    }

    private void DispatchSurfaceEvent(RoutedWebRequest request)
    {
        var surfaceEvent = Read<PluginSurfaceEvent>(request.Payload);
        if (!_surfaces.TryAccept(surfaceEvent, out _))
        {
            if (_surfaces.TryAcknowledgeRetiredClose(surfaceEvent))
            {
                _reply.PostResponse(request.Type, request.RequestId, new PluginSurfaceAcceptance(true));
                return;
            }
            throw new PluginDispatchException(
                "PLUGIN_SURFACE_TOKEN_INVALID",
                "Plugin surface token is invalid or expired.");
        }
        if (string.Equals(surfaceEvent.Event, PluginSurfaceEvents.Close, StringComparison.Ordinal))
        {
            _resourceHost.ForgetSurfaceToken(surfaceEvent.SurfaceToken);
        }
        SurfaceEventReceived?.Invoke(surfaceEvent);
        _reply.PostResponse(
            request.Type,
            request.RequestId,
            new PluginSurfaceAcceptance(true));
    }

    private static T Read<T>(JsonElement payload) where T : notnull
    {
        if (payload.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null)
        {
            throw new JsonException("Payload is required.");
        }
        return payload.Deserialize<T>(JsonOptions)
            ?? throw new JsonException("Payload did not deserialize.");
    }

    private async Task<PluginRuntimeInstallPlan> InspectInstallAsync(
        PluginInspectInstallParams request,
        CancellationToken token)
    {
        if (!PluginPackageSourceTokens.TryGetPickKind(request.SourceLocation, out var kind))
        {
            throw new PluginDispatchException(
                "PLUGIN_SOURCE_NOT_HOST_SELECTED",
                "Plugin sources must be selected by the native host.");
        }
        string? sourceLocation = await _packagePicker.PickAsync(kind, token).ConfigureAwait(false);
        if (string.IsNullOrWhiteSpace(sourceLocation))
        {
            throw new PluginDispatchException(
                "PLUGIN_SOURCE_SELECTION_CANCELLED",
                "Plugin source selection was cancelled.");
        }
        HostInstallPlanBinding binding = CapturePluginBinding();
        // The host owns the plan identity: the id is generated here, sent with
        // the private inspection payload and its echo is verified before the
        // plan is ever admitted to the lease registry.
        string planId = NewInstallPlanId();
        var plan = await binding.Gateway.InspectInstallAsync(
            new PluginInspectInstallExecutionParams(
                binding.Context.ProjectKey,
                binding.Context.ProjectRevision,
                sourceLocation,
                planId),
            token).ConfigureAwait(false);
        VerifyPlanEcho(plan, planId);
        plan = await BindPlanTargetAsync(binding, plan, token).ConfigureAwait(false);
        AdmitInstallPlan(binding, plan, null);
        return plan with { SourceLocation = HostManagedSource };
    }

    private async Task<PluginRuntimeInstallPlan> InspectGitHubInstallAsync(
        PluginGitHubInspectParams request,
        RemoteInspectionScope scope)
    {
        if (_githubSource is null)
        {
            throw new PluginDispatchException(
                "PLUGIN_GITHUB_SOURCE_UNAVAILABLE",
                "远程插件来源在当前运行模式下不可用。");
        }
        // The project binding is captured before the first byte is downloaded,
        // so a plan can only ever be admitted for the project that asked for it.
        HostInstallPlanBinding binding = CapturePluginBinding();
        // A Python-only exit or a same-Go-epoch replacement retires only the
        // transport: the registry's gateway generation is observed through the
        // transport's own handle, so the download stops and never reaches it.
        CancellationTokenSource? gatewayLifetime = CaptureGatewayLifetime(binding.Gateway);
        // The authority operation lease is the registry's existing cancellation
        // handle: every gateway or project transition retires its token, which
        // aborts an in-flight download instead of letting it be admitted later.
        if (gatewayLifetime is null
            || !_authority.TryAcquire(
                binding.Authority,
                out ProductAuthorityEpoch.ProductAuthorityOperationLease? authorityLease)
            || authorityLease is null)
        {
            throw StaleInstallPlan();
        }
        using (authorityLease)
        // The scope already carries the outer token, the renderer handle and
        // the budget started before the cold-start ensure; this link adds the
        // authority epoch and the transport and is the only token used below.
        using (var linked = CancellationTokenSource.CreateLinkedTokenSource(
            scope.Token, authorityLease.Token, gatewayLifetime.Token))
        {
            CancellationToken token = linked.Token;
            DownloadedPluginPackage? download = null;
            try
            {
                download = await _githubSource.DownloadAsync(request.Repository, token)
                    .ConfigureAwait(false);
                // A transition during the download retired the binding; release
                // the cache instead of inspecting it for the previous project.
                token.ThrowIfCancellationRequested();
                // The host owns the plan identity: the id is generated here, sent with
                // the private inspection payload and its echo is verified before the
                // plan is ever admitted to the lease registry.
                string planId = NewInstallPlanId();
                var plan = await binding.Gateway.InspectInstallAsync(
                    new PluginInspectInstallExecutionParams(
                        binding.Context.ProjectKey,
                        binding.Context.ProjectRevision,
                        download.Path,
                        planId),
                    token).WaitAsync(token).ConfigureAwait(false);
                VerifyPlanEcho(plan, planId);
                plan = await BindPlanTargetAsync(binding, plan, token).WaitAsync(token).ConfigureAwait(false);
                // A backend that ignored cancellation and answered after the
                // budget must not get its plan admitted either.
                token.ThrowIfCancellationRequested();
                DownloadedPluginPackage admittedPackage = download;
                download = null;
                AdmitInstallPlan(binding, plan, admittedPackage, () => !scope.RendererRetired);
                return plan with { SourceLocation = HostManagedSource };
            }
            catch (OperationCanceledException) when (scope.RendererRetired && !scope.Outer.IsCancellationRequested)
            {
                // Renderer-only recovery: nobody is left to receive this plan.
                throw StaleInstallPlan();
            }
            catch (OperationCanceledException)
                when ((authorityLease.Token.IsCancellationRequested || gatewayLifetime.IsCancellationRequested)
                    && !scope.Outer.IsCancellationRequested)
            {
                throw StaleInstallPlan();
            }
            catch (OperationCanceledException)
                when (token.IsCancellationRequested && !scope.Outer.IsCancellationRequested)
            {
                throw new PluginDispatchException(
                    "PLUGIN_INSTALL_INSPECT_TIMEOUT",
                    $"远程 Release 检查超过 {_remoteInspectBudget.TotalSeconds:0} 秒预算，已放弃检查，请检查网络后重试。");
            }
            finally
            {
                // Any path that did not hand the package to a lease releases it.
                download?.Dispose();
            }
        }
    }

    private RemoteInspectionScope BeginRemoteInspection(CancellationToken token)
    {
        CancellationTokenSource rendererLifetime;
        lock (_gatewayGate)
        {
            rendererLifetime = _rendererLifetime;
        }
        return new RemoteInspectionScope(token, rendererLifetime, _remoteInspectBudget);
    }

    /// <summary>
    /// One in-flight remote inspection: the renderer handle taken when the
    /// request arrived and the single wall-clock budget, which starts before
    /// the cold-start ensure so gateway start-up, download, backend inspection
    /// and admission share one window. Renderer-only recovery, a Python-only
    /// exit and a same-epoch replacement all cancel it without touching Go.
    /// </summary>
    private sealed class RemoteInspectionScope : IDisposable
    {
        public RemoteInspectionScope(
            CancellationToken outer,
            CancellationTokenSource rendererLifetime,
            TimeSpan budget)
        {
            Outer = outer;
            RendererLifetime = rendererLifetime;
            Cancellation = CancellationTokenSource.CreateLinkedTokenSource(outer, rendererLifetime.Token);
            Cancellation.CancelAfter(budget);
        }

        public CancellationToken Outer { get; }
        public CancellationTokenSource RendererLifetime { get; }
        public CancellationTokenSource Cancellation { get; }
        public CancellationToken Token => Cancellation.Token;
        public bool RendererRetired => RendererLifetime.IsCancellationRequested;

        public void Dispose() => Cancellation.Dispose();
    }

    private static string NewInstallPlanId()
        => $"plugin-plan-{Guid.NewGuid():N}"[..24];

    private async Task<PluginRuntimeInstallPlan> BindPlanTargetAsync(
        HostInstallPlanBinding binding, PluginRuntimeInstallPlan plan, CancellationToken token)
    {
        if (!UsesSurfaceApi(plan.Manifest))
            plan = plan with { BlockingReasons = (plan.BlockingReasons ?? []).Append("plugin_worker_retired").Distinct().ToArray() };
        // Production reads the Go authority directly; the renderer never supplies this binding.
        // Standalone gateways may provide the same binding from their authority-backed inspection.
        if (_sharedRpc is null) return plan;
        JsonElement catalog = await _sharedRpc("plugin.listCatalog",
            JsonSerializer.SerializeToElement(new PluginCatalogListParams(binding.Context.ProjectKey), JsonOptions), token)
            .ConfigureAwait(false);
        var current = (catalog.Deserialize<PluginRuntimeSnapshot[]>(JsonOptions)
            ?? throw new JsonException("Invalid plugin catalog."))
            .SingleOrDefault(item => item.PluginId == plan.Manifest.PluginId);
        if (current is not null && string.IsNullOrWhiteSpace(current.InstallationId)) throw StaleInstallPlan();
        return plan with { TargetInstallationId = current?.InstallationId, TargetRevision = current?.Revision };
    }

    private static void VerifyPlanEcho(PluginRuntimeInstallPlan plan, string planId)
    {
        if (!string.Equals(plan.PlanId, planId, StringComparison.Ordinal))
        {
            throw new PluginDispatchException(
                "PLUGIN_INSTALL_PLAN_STALE",
                "Plugin install plan identity was not echoed by the backend.");
        }
    }

    private async Task CommitInstallAsync(
        RoutedWebRequest routed,
        PluginCommitInstallParams request,
        CancellationToken token)
    {
        await using HostInstallPlanOperation operation =
            BeginInstallPlanOperation(request.PlanId);
        if (operation.Plan.Plan.TargetInstallationId is not null || operation.Plan.Plan.TargetRevision is not null)
            throw StaleInstallPlan();
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(
            token,
            operation.Authority.Token);
        long catalogGeneration = AdvanceCatalogProjection();
        bool catalogCompleted = false;
        try
        {
            HostInstallPlanBinding binding = operation.Plan.Binding;
            // The full execution payload comes exclusively from the consumed
            // lease; the renderer's frozen commit DTO never carries it.
            if (!_installLeases.TryStartOperation(
                    operation,
                    _ => binding.Gateway.CommitInstallAsync(
                        new PluginCommitInstallExecutionParams(
                            binding.Context.ProjectKey,
                            operation.Plan.Plan,
                            binding.Context.ProjectRevision),
                        linked.Token),
                    out Task<PluginRuntimeSnapshot>? pending)
                || pending is null)
            {
                throw StaleInstallPlan();
            }
            PluginRuntimeSnapshot snapshot = await pending.WaitAsync(linked.Token)
                .ConfigureAwait(false);
            PluginProjectContext? projectionContext = _projectContext();
            string? cacheRoot = _packageCacheRoot?.Invoke(snapshot.ProjectKey);
            if (!_installLeases.TryFinishOperation(operation, () =>
            {
                lock (_catalogProjectionGate)
                {
                    _reply.PostResponse(routed.Type, routed.RequestId,
                        catalogGeneration == _catalogProjectionGeneration
                            ? ProjectSnapshot(snapshot, projectionContext, cacheRoot) : SanitizeSnapshot(snapshot));
                    ++_catalogProjectionGeneration;
                    catalogCompleted = true;
                }
            }))
            {
                throw StaleInstallPlan();
            }
        }
        catch (OperationCanceledException) when (operation.Authority.Token.IsCancellationRequested)
        {
            throw StaleInstallPlan();
        }
        finally { if (!catalogCompleted) AdvanceCatalogProjection(); }
    }

    private async Task UpgradeAsync(
        RoutedWebRequest routed,
        PluginUpgradeParams request,
        CancellationToken token)
    {
        await using HostInstallPlanOperation operation = BeginInstallPlanOperation(
            request.PlanId,
            request.PluginId);
        if (string.IsNullOrWhiteSpace(operation.Plan.Plan.TargetInstallationId)
            || operation.Plan.Plan.TargetRevision is null or < 1) throw StaleInstallPlan();
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(
            token,
            operation.Authority.Token);
        long catalogGeneration = AdvanceCatalogProjection();
        bool catalogCompleted = false;
        try
        {
            HostInstallPlanBinding binding = operation.Plan.Binding;
            if (!_installLeases.TryStartOperation(
                    operation,
                    _ => binding.Gateway.UpgradeAsync(
                        new PluginUpgradeExecutionParams(
                            binding.Context.ProjectKey,
                            request.PluginId,
                            operation.Plan.Plan,
                            binding.Context.ProjectRevision),
                        linked.Token),
                    out Task<PluginRuntimeSnapshot>? pending)
                || pending is null)
            {
                throw StaleInstallPlan();
            }
            PluginRuntimeSnapshot snapshot = await pending.WaitAsync(linked.Token)
                .ConfigureAwait(false);
            PluginProjectContext? projectionContext = _projectContext();
            string? cacheRoot = _packageCacheRoot?.Invoke(snapshot.ProjectKey);
            if (!_installLeases.TryFinishOperation(operation, () =>
            {
                lock (_catalogProjectionGate)
                {
                    _reply.PostResponse(routed.Type, routed.RequestId,
                        catalogGeneration == _catalogProjectionGeneration
                            ? ProjectSnapshot(snapshot, projectionContext, cacheRoot) : SanitizeSnapshot(snapshot));
                    ++_catalogProjectionGeneration;
                    catalogCompleted = true;
                }
            }))
            {
                throw StaleInstallPlan();
            }
        }
        catch (OperationCanceledException) when (operation.Authority.Token.IsCancellationRequested)
        {
            throw StaleInstallPlan();
        }
        finally { if (!catalogCompleted) AdvanceCatalogProjection(); }
    }

    private PluginInstallCancelResult CancelInstall(
        PluginInstallCancelParams request)
    {
        // Cancellation is host-owned and fully local: the plan lease is taken
        // and its download disposed without any backend round trip. Python
        // holds no acceptable-plan ledger, so there is nothing to cancel there.
        bool owned = _installLeases.TryTake(request.PlanId, out HostInstallPlanLease? lease);
        lease?.Package?.Dispose();
        return new PluginInstallCancelResult(owned);
    }

    private async Task<PluginRuntimeSnapshot> RollbackAsync(
        IPluginRpcGateway gateway, PluginRollbackParams request, CancellationToken token)
    {
        long generation = AdvanceCatalogProjection();
        bool catalogCompleted = false;
        try
        {
            var snapshot = await gateway.RollbackAsync(request, token).ConfigureAwait(false);
            PluginProjectContext? context = _projectContext();
            string? cacheRoot = _packageCacheRoot?.Invoke(snapshot.ProjectKey);
            lock (_catalogProjectionGate)
            {
                var projected = generation == _catalogProjectionGeneration
                    ? ProjectSnapshot(snapshot, context, cacheRoot) : SanitizeSnapshot(snapshot);
                ++_catalogProjectionGeneration;
                catalogCompleted = true;
                return projected;
            }
        }
        finally { if (!catalogCompleted) AdvanceCatalogProjection(); }
    }

    private async Task<PluginRuntimeSnapshot> SetEnabledExecutionAsync(
        IPluginRpcGateway gateway, PluginSetEnabledParams request, CancellationToken token)
    {
        PluginProjectContext? context = _projectContext();
        if (context is null || context.ProjectKey != request.ProjectKey) throw StaleTask();
        if (string.IsNullOrWhiteSpace(request.InstallationId) || request.ExpectedRevision < 1)
            throw new PluginDispatchException("BAD_PAYLOAD", "Installation identity and revision are required.");
        long generation = AdvanceCatalogProjection();
        bool completed = false;
        try
        {
            var snapshot = await gateway.SetEnabledExecutionAsync(new(request.ProjectKey, request.PluginId,
                request.Enabled, request.InstallationId, request.ExpectedRevision), token).ConfigureAwait(false);
            if (context != _projectContext() || !ReferenceEquals(gateway, CaptureGatewayOrNull())) throw StaleTask();
            string? root = _packageCacheRoot?.Invoke(snapshot.ProjectKey);
            lock (_catalogProjectionGate)
            {
                var projected = generation == _catalogProjectionGeneration
                    ? ProjectSnapshot(snapshot, context, root) : SanitizeSnapshot(snapshot);
                ++_catalogProjectionGeneration;
                completed = true;
                return projected;
            }
        }
        finally { if (!completed) AdvanceCatalogProjection(); }
    }

    private async Task<PluginRuntimeUninstallResult> UninstallAsync(
        PluginUninstallParams request,
        CancellationToken token)
    {
        if (string.IsNullOrWhiteSpace(request.InstallationId) || request.ExpectedRevision < 1)
            throw new PluginDispatchException("BAD_PAYLOAD", "Installation identity and revision are required.");
        AdvanceCatalogProjection();
        bool catalogCompleted = false;
        try
        {
            var result = await _gateway!.UninstallAsync(request, token).ConfigureAwait(false);
            lock (_catalogProjectionGate)
            {
                if (result.Uninstalled
                    && _resourceHost.UnregisterInstalledIfCurrent(request.ProjectKey, request.PluginId, request.InstallationId))
                {
                    _nativePlugins.TryRemove((request.ProjectKey, request.PluginId), out _);
                }
                ++_catalogProjectionGeneration;
                catalogCompleted = true;
            }
            return result;
        }
        finally { if (!catalogCompleted) AdvanceCatalogProjection(); }
    }

    /// <summary>
    /// Generates the task/run identity, registers the task in the host-owned
    /// registry BEFORE the executor is invoked, and then starts the closed
    /// host-only execution entry. The executor receives the identity and
    /// returns only descriptive metadata echoing it; it never owns the
    /// lifecycle. A start that fails or returns from a retired generation is
    /// settled (failed/aborted) so no task ever exists without a host owner.
    /// </summary>
    /// <summary>
    /// Answers public task state from the host-owned registry. Python is never
    /// queried, so a lost client cannot leave a task permanently running.
    /// </summary>
    private PluginRuntimeTaskSnapshot GetTask(PluginTaskParams request)
    {
        if (_taskRegistry.TryGetTask(request.TaskId, out PluginRuntimeTaskSnapshot snapshot))
        {
            return snapshot;
        }
        throw UnknownTask();
    }

    private Task<PluginRuntimeTaskSnapshot> CancelTaskAsync(
        PluginTaskParams request,
        CancellationToken token)
    {
        var outcome = _taskRegistry.RequestCancel(request.TaskId, out var snapshot, out _);
        if (outcome == HostPluginTaskCancelOutcome.NotFound) throw UnknownTask();
        return Task.FromResult(snapshot);
    }

    /// <summary>
    /// Resolves a confirmation only while its run is pending on the current
    /// generation. Late confirmations are answered as expired without ever
    /// reaching an executor, so they cannot revive a retired run.
    /// #482: application/headless confirmations are NATIVE-ONLY — a resolve
    /// arriving from the web bridge is rejected before the one-shot registry
    /// decision is consumed; the native host window keeps the sole entry.
    /// </summary>
    private Task<PluginRuntimeInteractionResolveResult> ResolveInteractionAsync(
        PluginResolveInteractionParams request,
        CancellationToken token,
        bool fromNativeHost = false)
    {
        PluginRuntimeInteractionResolveResult decision =
            _taskRegistry.BeginInteractionResolve(request, fromNativeHost);
        if (decision.Status == "native-required")
            throw new PluginDispatchException("PLUGIN_NATIVE_CONFIRMATION_REQUIRED",
                "无界面/全视口插件动作的确认只能由宿主原生窗口批准。");
        return Task.FromResult(decision);
    }

    private static PluginDispatchException RetiredExecution() => new(
        "plugin_worker_retired", "旧插件 Worker 执行入口已退役；请迁移到 API 3.x 隔离插件运行环境。");

    private static PluginDispatchException StaleTask() => new(
        "PLUGIN_TASK_STALE",
        "Plugin task belongs to a retired project session.");

    private Func<Func<bool>, bool>? GateSharedReadTerminal(
        string requestType,
        PluginProjectContext context)
    {
        if (_sharedReadEmitGate is null) return null;
        Func<Func<bool>, bool> gate = _sharedReadEmitGate(context);
        return post =>
        {
            if (gate(post)) return true;
            SafeDiagnosticTrace(
                $"Plugin shared read terminal was dropped as retired at emit; " +
                $"type={requestType}");
            return false;
        };
    }

    /// <summary>
    /// Captures the shared-read emission gate for one request admission.
    /// The host epoch lease is taken inside the publication gate; its token is
    /// copied and the observer disposed immediately so a close drain never
    /// waits for the queued terminal. The terminal commits only when,
    /// atomically under the publication gate, the copied token is still
    /// uncancelled AND the admitting (workspace, epoch) is the current opened
    /// Idle session: a close drain permanently cancels the old token and a
    /// protection-failure rollback resumes the same UUID/epoch with a fresh
    /// token, so an old terminal can never revive. A failed capture rejects
    /// the gate outright — never a null fallback.
    /// </summary>
    internal static Func<Func<bool>, bool> CaptureSharedReadEmitGate(
        WorkspaceSessionManager sessions,
        WorkspaceSessionEnvelopeFilter filter,
        PluginProjectContext context)
    {
        string key = context.ProjectKey;
        if (key.Length <= "local:".Length
            || !key.StartsWith("local:", StringComparison.Ordinal)
            || !Guid.TryParseExact(key.AsSpan("local:".Length), "N", out Guid workspaceId))
        {
            return _ => false;
        }
        ulong epoch = context.SessionGeneration;
        CancellationToken capturedToken = default;
        bool admitted = sessions.TryUseCurrentSession(
            workspaceId,
            epoch,
            () =>
            {
                if (!filter.TryCaptureHost(
                        workspaceId,
                        epoch,
                        Guid.NewGuid(),
                        out WorkspaceRequestEpochLease? lease)
                    || lease is null)
                {
                    return false;
                }
                // Copy the epoch token, then release the observer immediately:
                // only the copied token's cancellation state is read later,
                // never the disposed lease.
                capturedToken = lease.CancellationToken;
                lease.Dispose();
                return true;
            });
        if (!admitted)
        {
            return _ => false;
        }
        // The token check lives INSIDE the publication action: checking it
        // outside the lock would let a paused caller observe an uncancelled
        // token, then drain-cancel, then a same-UUID/epoch rollback resume,
        // and only then acquire and emit a revived late terminal.
        return post => sessions.TryUseCurrentSession(
            workspaceId,
            epoch,
            () => !capturedToken.IsCancellationRequested && post());
    }

    /// <summary>
    /// Maps a shared-read failure exactly like the unguarded dispatch catches
    /// and commits it only through the session emission gate, so the original
    /// code stays visible for a current scope while a retired scope emits
    /// nothing.
    /// </summary>
    private void PostSharedReadFailure(
        RoutedWebRequest request,
        Exception exception,
        CancellationToken token,
        Func<Func<bool>, bool> emitGate)
    {
        string message;
        string? code;
        switch (exception)
        {
            case JsonException:
                message = "Plugin request payload is invalid.";
                code = "BAD_PAYLOAD";
                break;
            case PluginDispatchException dispatch:
                message = dispatch.Message;
                code = dispatch.Code;
                break;
            case RpcRemoteException remote when
                request.Type.StartsWith("plugin.protection.", StringComparison.Ordinal)
                && remote.ErrorData is { } errorData
                && ProductRpcErrorMapper.TryMap(errorData, out var protection):
                message = protection.GetProperty("error").GetProperty("message").GetString()!;
                code = protection.GetProperty("error").GetProperty("code").GetString();
                break;
            case GitHubPluginSourceException github:
                message = github.Message;
                code = github.Code;
                break;
            case OperationCanceledException when token.IsCancellationRequested:
                message = "Plugin request was cancelled.";
                code = "PLUGIN_REQUEST_CANCELLED";
                break;
            default:
                message = "Plugin operation failed.";
                code = "PLUGIN_OPERATION_FAILED";
                SafeTrace(() => Trace.TraceError(DiagnosticEvent.Failure(
                    "VibeTable.Desktop.PluginRequestDispatcher",
                    request.Type,
                    exception.GetType().Name)));
                SafeDiagnosticTrace(
                    $"Plugin request failed; type={request.Type}; " +
                    $"exception={exception.GetType().Name}");
                break;
        }
        _reply.TryPostOperationFailed(request.RequestId, message, code, emitGate: emitGate);
    }

    private static PluginDispatchException UnknownTask() => new(
        "PLUGIN_TASK_NOT_FOUND",
        "Plugin task was not found for the current project session.");

    private sealed record NativeActions(IReadOnlyList<PluginRuntimeAction> Declared, string[] Available);
    private readonly System.Collections.Concurrent.ConcurrentDictionary<(string, string), NativeActions> _nativePlugins = new();

    /// <summary>
    /// Native confirmation entry: the same one-shot registry decision the web
    /// footer used for legacy surfaces — the host window is not a second
    /// approval state, and it is the ONLY entry for application/headless.
    /// </summary>
    internal Task<PluginRuntimeInteractionResolveResult> ResolveInteractionForHostAsync(
        PluginResolveInteractionParams request)
        => ResolveInteractionAsync(request, CancellationToken.None, fromNativeHost: true);

    private static bool UsesSurfaceApi(PluginRuntimeManifest manifest)
        => manifest.Schema == "vibetable.plugin-manifest.v2"
            && manifest.Compatibility.ValueKind == JsonValueKind.Object
            && manifest.Compatibility.TryGetProperty("pluginApi", out var api)
            && api.ValueKind == JsonValueKind.String && api.GetString() == "3.x"
            && manifest.Actions.All(action => action.WorkerEntry is null);

    private long CaptureCatalogProjection()
    {
        lock (_catalogProjectionGate) return _catalogProjectionGeneration;
    }

    private long AdvanceCatalogProjection()
    {
        lock (_catalogProjectionGate) return ++_catalogProjectionGeneration;
    }

    private PluginRuntimeSnapshot ProjectSnapshot(
        PluginRuntimeSnapshot snapshot, PluginProjectContext? context, string? cacheRoot)
    {
        string? localPackage = PluginRetainedPackage.PathFor(cacheRoot, snapshot.PackageHash);
        bool registered = UsesSurfaceApi(snapshot.Manifest) && snapshot.BlockingReasons is not { Count: > 0 }
            && snapshot.Status == "enabled" && localPackage is not null && PluginRetainedPackage.IsLocalArchive(localPackage)
            && _resourceHost.TryRegisterInstalled(
            snapshot.ProjectKey,
            snapshot.PluginId,
            localPackage,
            snapshot.PackageHash, snapshot.InstallationId, snapshot.Revision);
        if (!registered) _resourceHost.UnregisterInstalled(snapshot.ProjectKey, snapshot.PluginId);
        PluginRuntimeManifest manifest = snapshot.Manifest with
        {
            Ui = ProjectCustomViews(snapshot, registered, context),
            Actions = ProjectActionSurfaces(snapshot, registered, context),
        };
        if (UsesSurfaceApi(snapshot.Manifest))
        {
            List<string> availableActions =
            [
                .. (manifest.Ui.TryGetProperty("customViews", out var views) && views.ValueKind == JsonValueKind.Array
                    ? views.EnumerateArray().Where(view => view.TryGetProperty("surfaceToken", out var token) && token.ValueKind == JsonValueKind.String
                        && _surfaces.TryGet(token.GetString()!, out _) && view.TryGetProperty("actionId", out _))
                        .Select(view => view.GetProperty("actionId").GetString()!) : []),
                .. manifest.Actions
                    .Where(action => (action.EffectivePresentation == "application" || action.EffectivePresentation == "headless")
                        && action.SurfaceToken is not null
                        && _surfaces.TryGet(action.SurfaceToken, out _))
                    .Select(action => action.ActionId),
            ];
            _nativePlugins[(snapshot.ProjectKey, snapshot.PluginId)] = new(manifest.Actions, [.. availableActions]);
        }
        else _nativePlugins.TryRemove((snapshot.ProjectKey, snapshot.PluginId), out _);
        return snapshot with
        {
            SourceLocation = HostManagedSource,
            Manifest = manifest,
        };
    }

    /// <summary>
    /// Derives host-owned surfaces for application/headless actions. The
    /// declared entry stays on the action; src/token are projection-only
    /// fields that never persist in the stored manifest.
    /// </summary>
    private IReadOnlyList<PluginRuntimeAction> ProjectActionSurfaces(PluginRuntimeSnapshot snapshot, bool registered, PluginProjectContext? context)
    {
        var projected = new List<PluginRuntimeAction>(snapshot.Manifest.Actions.Count);
        foreach (PluginRuntimeAction action in snapshot.Manifest.Actions)
        {
            if (action.EffectivePresentation is not ("application" or "headless"))
            {
                projected.Add(action);
                continue;
            }
            if (!registered || action.Invocation != "manual" || string.IsNullOrWhiteSpace(action.Entry)
                || !PluginResourceHost.SupportsPresentationEntry(action.EffectivePresentation, action.Entry))
            {
                projected.Add(action with { SurfaceSrc = null, SurfaceToken = null, SurfaceTitle = null });
                continue;
            }
            // A plugin that declares compatibility.surfaceLifecycle opts its manual
            // application action into background pre-warming: the surface is prepared
            // off-screen and the host admits reads only until the user opens it.
            bool prewarm = context is not null && context != _prewarmPausedContext
                && action.EffectivePresentation == "application"
                && snapshot.Manifest.Compatibility.TryGetProperty("surfaceLifecycle", out var lifecycle)
                && lifecycle.ValueKind == JsonValueKind.String
                && lifecycle.GetString() == PluginContractVersions.SurfaceLifecycle;
            var surface = _resourceHost.OpenSurface(
                snapshot.ProjectKey,
                snapshot.PluginId,
                action.Entry,
                action.ActionId,
                action.EffectivePresentation,
                prewarm ? PluginSurfacePhases.Background : PluginSurfacePhases.Foreground);
            if (context is not null)
                _surfaces.BindIdentity(surface.SurfaceToken, context, snapshot.Revision,
                    snapshot.Manifest.Compatibility.TryGetProperty("pluginApi", out var version) ? version.GetString() ?? "" : "", snapshot.Version, action.ActionId,
                    action.Risk, action.Entry, action.EffectivePresentation, snapshot.InstallationId);
            projected.Add(action with
            {
                SurfaceSrc = surface.DocumentUri.ToString(),
                SurfaceToken = surface.SurfaceToken,
                SurfaceTitle = LocalizeTitle(action.DisplayName, action.ActionId),
                // Only a token the Host currently grants in background is projected; foreground
                // stays implicit. The renderer mounts a frame hidden for that value alone, so an
                // application beyond the background cap keeps its normal manual entry.
                SurfacePhase = surface.Phase == PluginSurfacePhases.Background ? PluginSurfacePhases.Background : null,
            });
        }
        return projected;
    }

    private static string LocalizeTitle(IReadOnlyDictionary<string, string> displayName, string fallback)
    {
        foreach (string locale in new[] { "zh-CN", "en-US" })
        {
            if (displayName.TryGetValue(locale, out string? value) && !string.IsNullOrWhiteSpace(value))
            {
                return value;
            }
        }
        return displayName.Values.FirstOrDefault() ?? fallback;
    }

    private JsonElement ProjectCustomViews(PluginRuntimeSnapshot snapshot, bool registered, PluginProjectContext? context)
    {
        JsonObject? ui;
        try
        {
            ui = JsonNode.Parse(snapshot.Manifest.Ui.GetRawText()) as JsonObject;
        }
        catch (JsonException)
        {
            return snapshot.Manifest.Ui;
        }
        if (ui?["customViews"] is not JsonArray views)
        {
            return snapshot.Manifest.Ui;
        }

        var candidates = views.OfType<JsonObject>().ToArray();
        foreach (JsonObject view in candidates)
        {
            view.Remove("src");
            view.Remove("surfaceToken");
            if (!registered) continue;
            string? entry = ReadNodeString(view["entry"]);
            if (string.IsNullOrWhiteSpace(entry)
                || new[] { "entry", "html", "script", "style" }.Any(key =>
                    ReadNodeString(view[key]) is string resource && PluginResourceHost.IsHostReservedPath(resource)))
            {
                continue;
            }
            string? actionId = ReadNodeString(view["actionId"]);
            if (string.IsNullOrWhiteSpace(actionId)
                || !snapshot.Manifest.Actions.Any(action => action.ActionId == actionId)) continue;
            var surface = _resourceHost.OpenSurface(
                snapshot.ProjectKey,
                snapshot.PluginId,
                entry, actionId);
            if (context is not null)
                _surfaces.BindIdentity(surface.SurfaceToken, context, snapshot.Revision,
                    snapshot.Manifest.Compatibility.TryGetProperty("pluginApi", out var version) ? version.GetString() ?? "" : "", snapshot.Version, actionId,
                    snapshot.Manifest.Actions.FirstOrDefault(action => action.ActionId == actionId)?.Risk ?? "", entry, installationId: snapshot.InstallationId);
            view["actionId"] = actionId;
            view["src"] = surface.DocumentUri.ToString();
            view["surfaceToken"] = surface.SurfaceToken;
            view["title"] ??= view["viewId"]?.DeepClone() ?? JsonValue.Create(actionId);
        }
        return JsonSerializer.SerializeToElement(ui, JsonOptions);
    }

    private static string? ReadNodeString(JsonNode? node)
    {
        try
        {
            return node?.GetValue<string>();
        }
        catch (InvalidOperationException)
        {
            return null;
        }
    }

    internal PluginEventEnvelope ProjectCatalogEvent(JsonElement payload)
    {
        PluginEventEnvelope envelope = payload.Deserialize<PluginEventEnvelope>(JsonOptions)
            ?? throw new JsonException("Invalid plugin catalog event.");
        PluginRuntimeSnapshot snapshot = envelope.Snapshot.Deserialize<PluginRuntimeSnapshot>(JsonOptions)
            ?? throw new JsonException("Invalid plugin catalog snapshot.");
        if (envelope.Contract != PluginContractVersions.Event || envelope.EventType != "plugin.catalog.changed"
            || envelope.ProjectKey != snapshot.ProjectKey || envelope.EntityId != snapshot.PluginId
            || envelope.Revision != snapshot.Revision || envelope.Revision < 1
            || _projectContext()?.ProjectKey != envelope.ProjectKey)
            throw new JsonException("Plugin catalog event identity is invalid.");
        AdvanceCatalogProjection();
        snapshot = SanitizeSnapshot(snapshot);
        return envelope with { Snapshot = JsonSerializer.SerializeToElement(snapshot, JsonOptions) };
    }

    private static PluginRuntimeSnapshot SanitizeSnapshot(PluginRuntimeSnapshot snapshot)
    {
        // Recoverable SSE carries history. It invalidates the renderer catalog;
        // only an authority list/lifecycle result may bind or retire surfaces.
        var ui = JsonNode.Parse(snapshot.Manifest.Ui.GetRawText())!.AsObject();
        if (ui["customViews"] is JsonArray views)
            foreach (JsonObject view in views.OfType<JsonObject>())
            {
                view.Remove("src");
                view.Remove("surfaceToken");
            }
        snapshot = snapshot with
        {
            SourceLocation = HostManagedSource,
            Manifest = snapshot.Manifest with
            {
                Ui = JsonSerializer.SerializeToElement(ui, JsonOptions),
                Actions = snapshot.Manifest.Actions.Select(action => action with
                    { SurfaceSrc = null, SurfaceToken = null, SurfaceTitle = null }).ToArray(),
            },
        };
        return snapshot;
    }

    private void OnGatewayTerminated(IPluginRpcGateway gateway)
    {
        // Package plans belong to this Python transport; surface business tasks do not.
        ReleaseLeases(_installLeases.RetireGateway(gateway));
        CancellationTokenSource? lifetime;
        lock (_gatewayGate)
        {
            lifetime = ReferenceEquals(_gateway, gateway) ? _gatewayLifetime : null;
        }
        lifetime?.Cancel();
    }

    private void DetachGateway(IPluginRpcGateway? expected = null)
    {
        IPluginRpcGateway? gateway;
        CancellationTokenSource? lifetime;
        lock (_gatewayGate)
        {
            if (expected is not null && !ReferenceEquals(_gateway, expected)) return;
            gateway = _gateway;
            _gateway = null;
            lifetime = _gatewayLifetime;
            _gatewayLifetime = null;
        }
        if (gateway is not null)
        {
            ReleaseLeases(_installLeases.ClearGatewayAfterAuthorityTransition(gateway));
        }
        // Same Go epoch or not, the detached transport must not receive a
        // late remote inspection.
        lifetime?.Cancel();
        if (gateway is null)
        {
            return;
        }
        if (_gatewayTerminatedHandler is not null) gateway.Terminated -= _gatewayTerminatedHandler;
        _gatewayTerminatedHandler = null;
    }

    private HostInstallPlanBinding CapturePluginBinding()
    {
        HostInstallPlanBinding? binding = _installLeases.Capture();
        if (binding is null
            || binding.GatewayGeneration == 0
            || binding.Context.SessionGeneration == 0
            || string.IsNullOrWhiteSpace(binding.Context.ProjectKey)
            || string.IsNullOrWhiteSpace(binding.Context.ProjectRevision))
        {
            throw new PluginDispatchException(
                "PLUGIN_NOT_READY",
                "Plugin services are not available for the current project.");
        }
        return binding;
    }

    private void AdmitInstallPlan(
        HostInstallPlanBinding binding,
        PluginRuntimeInstallPlan plan,
        DownloadedPluginPackage? package,
        Func<bool>? admitAllowed = null)
    {
        if (plan.BlockingReasons is { Count: > 0 })
        {
            package?.Dispose();
            return;
        }
        if (!_installLeases.TryAdmit(binding, plan, package, out HostInstallPlanLease? replaced, admitAllowed))
        {
            // Nothing was admitted and Python keeps no plan, so the orphaned
            // download is the only resource to release.
            package?.Dispose();
            ReleaseLease(replaced);
            throw new PluginDispatchException(
                "PLUGIN_INSTALL_PLAN_STALE",
                "Plugin install plan is stale for the current project session.");
        }
        ReleaseLease(replaced);
    }

    private HostInstallPlanOperation BeginInstallPlanOperation(
        string planId,
        string? expectedPluginId = null)
    {
        if (!_installLeases.TryBeginOperation(
                planId,
                expectedPluginId,
                out HostInstallPlanOperation? operation,
                out HostInstallPlanLease? rejected)
            || operation is null)
        {
            rejected?.Package?.Dispose();
            throw StaleInstallPlan();
        }
        return operation;
    }

    private static PluginDispatchException StaleInstallPlan() => new(
        "PLUGIN_INSTALL_PLAN_STALE",
        "Plugin install plan is stale for the current project session.");

    private void SafeDiagnosticTrace(string message)
        => SafeTrace(() => _diagnosticTrace?.Invoke(message));

    private static void SafeTrace(Action trace)
    {
        try
        {
            trace();
        }
        catch
        {
        }
    }

    private void ReleaseLeases(IEnumerable<HostInstallPlanLease> leases)
    {
        foreach (HostInstallPlanLease lease in leases)
        {
            lease.Package?.Dispose();
        }
    }

    private void ReleaseLease(HostInstallPlanLease? lease)
        => lease?.Package?.Dispose();

    private IPluginRpcGateway? CaptureGatewayOrNull()
    {
        lock (_gatewayGate) return _gateway;
    }

    /// <summary>The cancellation handle of the binding's own transport, or null
    /// when that gateway was already detached or replaced.</summary>
    private CancellationTokenSource? CaptureGatewayLifetime(IPluginRpcGateway gateway)
    {
        lock (_gatewayGate)
        {
            return ReferenceEquals(_gateway, gateway) ? _gatewayLifetime : null;
        }
    }

    internal sealed class PluginDispatchException : Exception
    {
        public PluginDispatchException(string code, string message) : base(message)
            => Code = code;

        public string Code { get; }
    }
}
