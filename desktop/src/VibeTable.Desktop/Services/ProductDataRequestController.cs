using System.Diagnostics;
using System.Text.Json;
using VibeTable.Contracts;
using VibeTable.Infrastructure.Diagnostics;
using VibeTable.Infrastructure.Rpc;
using VibeTable.Infrastructure.Workspace;

namespace VibeTable.Desktop.Services;

/// <summary>
/// Owns the closed product-data and relation/Lookup request lifecycle. It
/// hides registry validation, workspace epoch protection, and
/// stable renderer error mapping behind one dispatch interface.
/// </summary>
public sealed class ProductDataRequestController
{
    private readonly IWebReplySink _reply;
    private readonly ProductRpcRouteSelector _routeSelector;
    private readonly WorkspaceSessionEnvelopeFilter? _sessionEnvelopeFilter;
    private readonly Action<string> _traceError;
    private readonly object _gatewayGate = new();
    private readonly FieldChangeProtectionPlanLedger _fieldChangePlans = new();
    private IProductDataRpcGateway? _gateway;
    private IProductSidecarRpcForwarder? _sidecarForwarder;

    public ProductDataRequestController(
        IWebReplySink reply,
        WorkspaceSessionEnvelopeFilter? sessionEnvelopeFilter = null,
        Action<string>? traceError = null)
        : this(
            reply,
            ProductRpcRouteSelector.Default,
            sessionEnvelopeFilter,
            traceError)
    {
    }

    internal ProductDataRequestController(
        IWebReplySink reply,
        ProductRpcRouteSelector routeSelector,
        WorkspaceSessionEnvelopeFilter? sessionEnvelopeFilter = null,
        Action<string>? traceError = null)
    {
        _reply = reply ?? throw new ArgumentNullException(nameof(reply));
        _routeSelector = routeSelector
            ?? throw new ArgumentNullException(nameof(routeSelector));
        _sessionEnvelopeFilter = sessionEnvelopeFilter;
        _traceError = traceError ?? (message => Trace.TraceError(message));
    }

    public IProductDataRpcGateway? CurrentGateway
    {
        get
        {
            lock (_gatewayGate)
                return _gateway;
        }
    }

    public static bool Handles(string requestType)
        => ProductDataRpcRegistry.Contains(requestType)
            || RelationLookupRpcRegistry.Contains(requestType);

    public void SetGateway(IProductDataRpcGateway gateway)
    {
        ArgumentNullException.ThrowIfNull(gateway);
        lock (_gatewayGate)
        {
            _gateway = gateway;
            _fieldChangePlans.ResetGateway();
        }
    }

    public bool ClearGateway(IProductDataRpcGateway expected)
    {
        ArgumentNullException.ThrowIfNull(expected);
        lock (_gatewayGate)
        {
            if (!ReferenceEquals(_gateway, expected))
                return false;
            _gateway = null;
            _fieldChangePlans.ResetGateway();
            return true;
        }
    }

    internal void SetProductSidecarForwarder(
        IProductSidecarRpcForwarder forwarder)
    {
        ArgumentNullException.ThrowIfNull(forwarder);
        lock (_gatewayGate)
            _sidecarForwarder = forwarder;
    }

    internal bool ClearProductSidecarForwarder(
        IProductSidecarRpcForwarder expected)
    {
        ArgumentNullException.ThrowIfNull(expected);
        lock (_gatewayGate)
        {
            if (!ReferenceEquals(_sidecarForwarder, expected))
                return false;
            _sidecarForwarder = null;
            return true;
        }
    }

    public Task DispatchAsync(RoutedWebRequest request)
        => ProductDataRpcRegistry.Contains(request.Type)
            ? DispatchProductAsync(request)
            : RelationLookupRpcRegistry.Contains(request.Type)
                ? DispatchRelationLookupAsync(request)
                : RejectUnknownAsync(request);

    private async Task DispatchRelationLookupAsync(RoutedWebRequest request)
    {
        WorkspaceRequestEpochLease? epochLease = null;
        if (_sessionEnvelopeFilter is not null
            && !_sessionEnvelopeFilter.TryCapture(request.Scope, out epochLease))
        {
            _reply.PostOperationFailed(
                request.RequestId,
                "Workspace request belongs to a stale or invalid session.",
                "BAD_WORKSPACE_SCOPE");
            return;
        }
        using WorkspaceRequestEpochLease? requestLease = epochLease;
        if (!RelationLookupRpcRegistry.TryGet(request.Type, out var endpoint))
        {
            RejectUnknown(request);
            return;
        }
        if (!_routeSelector.TrySelectRelation(
                request.Type,
                out ProductRpcRoute relationRoute))
        {
            RejectUnknown(request);
            return;
        }
        if (!endpoint.IsValidPayload(request.Payload))
        {
            _reply.PostOperationFailed(
                request.RequestId,
                $"{request.Type} has an invalid payload.",
                "BAD_PAYLOAD");
            return;
        }
        var (gateway, sidecarForwarder, _) = CaptureProductContext(request.Scope);
        if (relationRoute == ProductRpcRoute.PythonBff && gateway is null)
        {
            _reply.PostOperationFailed(
                request.RequestId,
                "数据服务尚未就绪。",
                "NOT_AUTHENTICATED");
            return;
        }
        try
        {
            JsonElement result;
            if (relationRoute == ProductRpcRoute.GoSidecar)
            {
                if (string.IsNullOrWhiteSpace(request.RequestId)
                    || request.Wire.ValueKind != JsonValueKind.Object)
                {
                    RejectPayload(request);
                    return;
                }
                if (sidecarForwarder is null)
                    throw new BackendUnavailableException(
                        "The Product Sidecar route is not bound.");
                ProductSidecarForwardResult forwarded =
                    await sidecarForwarder.ForwardAsync(
                        request.RequestId,
                        request.Type,
                        request.Wire,
                        request.Payload,
                        epochLease?.CancellationToken
                            ?? CancellationToken.None).ConfigureAwait(false);
                result = forwarded switch
                {
                    ProductSidecarSuccess success => success.Result,
                    ProductSidecarFailure failure => throw new RpcRemoteException(
                        failure.Error.Code,
                        failure.Error.Message,
                        failure.Error.Data),
                    _ => throw new BackendUnavailableException(
                        "The Product Sidecar returned an unknown outcome."),
                };
            }
            else
            {
                result = await endpoint.InvokeAsync(
                    gateway!,
                    request.Payload,
                    epochLease?.CancellationToken ?? CancellationToken.None).ConfigureAwait(false);
            }
            if (!IsRequestCurrent(epochLease))
            {
                PostRetiredRelationRequest();
                return;
            }
            _reply.PostResponse(request.Type, request.RequestId, result);
        }
        catch (Exception) when (!IsRequestCurrent(epochLease))
        {
            PostRetiredRelationRequest();
        }
        catch (JsonException)
        {
            RejectPayload(request);
        }
        catch (RpcRemoteException exception) when (exception.Code == -32602)
        {
            RejectPayload(request);
        }
        catch (Exception exception) when (exception is BackendUnavailableException
            or ObjectDisposedException
            || exception is RpcRemoteException { Code: -32030 })
        {
            _reply.PostOperationFailed(
                request.RequestId,
                "Local data service is unavailable.",
                "BACKEND_UNAVAILABLE");
        }
        catch (Exception)
        {
            TraceFailure(request.Type, "RELATION_LOOKUP_FAILED");
            _reply.PostOperationFailed(
                request.RequestId,
                "Relation or lookup operation failed.",
                "RELATION_LOOKUP_FAILED");
        }

        void PostRetiredRelationRequest()
        {
            if (string.IsNullOrWhiteSpace(request.RequestId)) return;
            _reply.PostOperationFailed(
                request.RequestId,
                "The workspace request was cancelled because its session ended.",
                "workspace.session_stale");
        }
    }

    private async Task DispatchProductAsync(RoutedWebRequest request)
    {
        WorkspaceRequestEpochLease? epochLease = null;
        if (_sessionEnvelopeFilter is not null
            && !_sessionEnvelopeFilter.TryCapture(request.Scope, out epochLease))
        {
            _reply.PostOperationFailed(
                request.RequestId,
                "Workspace request belongs to a stale or invalid session.",
                "BAD_WORKSPACE_SCOPE");
            return;
        }

        if (!ProductDataRpcRegistry.TryGet(request.Type, out var endpoint))
        {
            RejectUnknown(request);
            epochLease?.Dispose();
            return;
        }
        if (!endpoint.IsValidPayload(request.Payload))
        {
            _reply.PostOperationFailed(
                request.RequestId,
                $"{request.Type} has an invalid payload.",
                "BAD_PAYLOAD");
            epochLease?.Dispose();
            return;
        }
        if (!_routeSelector.TrySelectProduct(
                request.Type,
                endpoint.CapabilityCatalog,
                out ProductRpcRoute route))
        {
            RejectUnknown(request);
            epochLease?.Dispose();
            return;
        }
        (IProductDataRpcGateway? gateway,
            IProductSidecarRpcForwarder? sidecarForwarder,
            FieldChangeProtectionLedgerContext protectionContext) =
            CaptureProductContext(request.Scope);
        // Admission resolves the task kind through the same captured gateway
        // that will forward the request, so the decision cannot drift to a
        // different binding between the check and dispatch.
        if (MutatesWorkspaceForAdmission(endpoint, request.Payload, gateway)
            && _sessionEnvelopeFilter?.Current.OpenMode
                == WorkspaceOpenMode.ReadOnly)
        {
            _reply.PostOperationFailed(
                request.RequestId,
                "The workspace is open read-only.",
                "WORKSPACE_READ_ONLY");
            epochLease?.Dispose();
            return;
        }
        long startedTimestamp = Stopwatch.GetTimestamp();
        string stage = "protection";
        try
        {
            JsonElement forwardedPayload = await ProtectMutationAsync(
                request,
                endpoint,
                epochLease,
                protectionContext).ConfigureAwait(false);
            stage = "dispatch";
            if (!CanCompleteRequest(request, epochLease))
                return;
            JsonElement result;
            if (route == ProductRpcRoute.GoSidecar)
            {
                if (string.IsNullOrWhiteSpace(request.RequestId)
                    || request.Wire.ValueKind != JsonValueKind.Object)
                {
                    RejectPayload(request);
                    return;
                }
                if (sidecarForwarder is null)
                    throw new BackendUnavailableException(
                        "The Product Sidecar route is not bound.");
                ProductSidecarForwardResult forwarded =
                    await sidecarForwarder.ForwardAsync(
                        request.RequestId,
                        request.Type,
                        request.Wire,
                        forwardedPayload,
                        epochLease?.CancellationToken
                            ?? CancellationToken.None).ConfigureAwait(false);
                if (!CanCompleteRequest(request, epochLease))
                    return;
                if (forwarded is ProductSidecarFailure failure)
                {
                    PostSidecarFailure(
                        request,
                        failure.Error,
                        Stopwatch.GetElapsedTime(startedTimestamp).TotalMilliseconds);
                    return;
                }
                if (forwarded is not ProductSidecarSuccess success)
                    throw new BackendUnavailableException(
                        "The Product Sidecar returned an unknown outcome.");
                result = success.Result;
            }
            else
            {
                result = gateway is null
                    ? throw new BackendUnavailableException(
                        "The local data service is not ready.")
                    : await endpoint.InvokeAsync(
                        gateway,
                        forwardedPayload,
                        epochLease?.CancellationToken
                            ?? CancellationToken.None).ConfigureAwait(false);
            }
            if (!CanCompleteRequest(request, epochLease))
                return;
            endpoint.ProtectionPolicy?.ObserveSuccessfulResponse(
                result,
                _fieldChangePlans,
                protectionContext);
            _reply.PostResponse(request.Type, request.RequestId, result);
        }
        catch (OperationCanceledException)
            when (epochLease?.CancellationToken.IsCancellationRequested == true)
        {
            PostRetiredRequest(request);
        }
        catch (RpcRemoteException exception)
            when (exception.ErrorData is JsonElement data
                && ProductRpcErrorMapper.TryMap(data, out _))
        {
            if (!CanCompleteRequest(request, epochLease))
                return;
            ProductRpcErrorMapper.TryMap(exception.ErrorData!.Value, out var mapped);
            _reply.PostResponse(request.Type, request.RequestId, mapped);
        }
        catch (RpcRemoteException exception) when (exception.Code == -32602)
        {
            if (CanCompleteRequest(request, epochLease))
                RejectPayload(request);
        }
        catch (WorkspaceRegistryException exception)
        {
            if (CanCompleteRequest(request, epochLease))
            {
                // A snapshot rejection can carry a sidecar code unrelated to
                // the product method. Only this stage proves it was not sent.
                string code = stage == "protection"
                    ? endpoint.ProtectionRejectionCode ?? exception.Code
                    : exception.Code;
                _reply.PostOperationFailed(request.RequestId, exception.Message, code);
            }
        }
        catch (Exception exception)
            when (exception is BackendUnavailableException
                or ObjectDisposedException)
        {
            if (!CanCompleteRequest(request, epochLease))
                return;
            Trace.TraceWarning(
                $"Product data backend unavailable ({request.Type}): {exception.Message}");
            _reply.PostOperationFailed(
                request.RequestId,
                "Local data service is reconnecting.",
                "BACKEND_UNAVAILABLE");
        }
        catch (Exception exception)
        {
            if (!CanCompleteRequest(request, epochLease))
                return;
            // The stage token separates a pre-routing protection snapshot failure from dispatch.
            TraceFailure(
                request.Type,
                $"PRODUCT_RPC_FAILED:{exception.GetType().Name}",
                stage,
                Stopwatch.GetElapsedTime(startedTimestamp).TotalMilliseconds);
            _reply.PostOperationFailed(
                request.RequestId,
                "Product data operation failed.",
                "PRODUCT_DATA_FAILED");
        }
        finally
        {
            epochLease?.Dispose();
        }
    }

    /// <summary>
    /// Admission-level mutating check: the payload read-only lane plus the
    /// Host-registered task kind lane, resolved through the captured gateway
    /// that forwards this request — the kind never comes from the caller.
    /// </summary>
    private static bool MutatesWorkspaceForAdmission(
        ProductDataRpcEndpoint endpoint,
        JsonElement payload,
        IProductDataRpcGateway? gateway)
    {
        if (!endpoint.MutatesWorkspaceFor(payload))
            return false;
        if (endpoint.ReadOnlyTaskKind is { } allowedKind
            && gateway is JsonRpcProductDataGateway productGateway
            && payload.TryGetProperty("taskId", out JsonElement taskId)
            && taskId.ValueKind == JsonValueKind.String
            && productGateway.TryGetRegisteredTaskKind(taskId.GetString()!, out string registered)
            && string.Equals(registered, allowedKind, StringComparison.Ordinal))
            return false;
        return true;
    }

    private async Task<JsonElement> ProtectMutationAsync(
        RoutedWebRequest request,
        ProductDataRpcEndpoint endpoint,
        WorkspaceRequestEpochLease? epochLease,
        FieldChangeProtectionLedgerContext protectionContext)
    {
        ProtectionSnapshotPolicy? policy = endpoint.ProtectionPolicy;
        if (policy is null || !endpoint.MutatesWorkspaceFor(request.Payload))
            return request.Payload;
        ProtectionSnapshotReceipt? protection = null;
        if (policy.RequiresSnapshot(
                request.Payload,
                _fieldChangePlans,
                protectionContext)
            && _sessionEnvelopeFilter is not null)
        {
            protection =
                await _sessionEnvelopeFilter.ProtectCurrentWithReceiptAsync(
                    $"before-{request.Type}",
                    epochLease?.CancellationToken
                        ?? CancellationToken.None).ConfigureAwait(false);
        }
        return policy.RewritePayload(request.Payload, protection);
    }

    private (
        IProductDataRpcGateway? Gateway,
        IProductSidecarRpcForwarder? SidecarForwarder,
        FieldChangeProtectionLedgerContext ProtectionContext)
        CaptureProductContext(WorkspaceWireScope? scope)
    {
        lock (_gatewayGate)
        {
            return (
                _gateway,
                _sidecarForwarder,
                _fieldChangePlans.BeginRequest(scope));
        }
    }

    private void PostSidecarFailure(
        RoutedWebRequest request,
        ProductSidecarRpcError error,
        double elapsedMs)
    {
        if (error.Code == -32602)
        {
            RejectPayload(request);
            return;
        }
        if (error.Code == -32180
            && error.Data is JsonElement contentData
            && ProductRpcErrorMapper.TryMapContent(request.Type, contentData, out JsonElement contentMapped))
        {
            _reply.PostResponse(request.Type, request.RequestId, contentMapped);
            return;
        }
        if (error.Code == -32080 && error.Message == "Insights error"
            && error.Data is JsonElement versionData
            && ProductRpcErrorMapper.TryMapNamedRevision(request.Type, versionData, out JsonElement versionMapped))
        {
            _reply.PostResponse(request.Type, request.RequestId, versionMapped);
            return;
        }
        if (error.Data is JsonElement data
            && (error.Code == -32150
                || (error.Code == -32080
                    && ProductSidecarHttpGateway.IsValidPresetErrorData(request.Type, error.Message, data)))
            && ProductRpcErrorMapper.TryMap(data, out JsonElement mapped))
        {
            _reply.PostResponse(request.Type, request.RequestId, mapped);
            return;
        }
        // Only the numeric code is safe to persist; sidecar message and data may contain content.
        TraceFailure(
            request.Type,
            $"PRODUCT_RPC_FAILED:{error.Code}",
            "dispatch",
            elapsedMs);
        _reply.PostOperationFailed(
            request.RequestId,
            "Product data operation failed.",
            "PRODUCT_DATA_FAILED");
    }

    private bool CanCompleteRequest(
        RoutedWebRequest request, WorkspaceRequestEpochLease? epochLease)
    {
        if (IsRequestCurrent(epochLease)) return true;
        PostRetiredRequest(request);
        return false;
    }

    private void PostRetiredRequest(RoutedWebRequest request)
    {
        // The renderer settles this automatic read with its scoped retirement
        // lease, like Dashboard metadata. Keep mutation and admission failures.
        if (request.Type == "settings.readWorkCalendar") return;
        if (string.IsNullOrWhiteSpace(request.RequestId)) return;
        _reply.PostOperationFailed(
            request.RequestId,
            "The workspace request was cancelled because its session ended.",
            "workspace.session_stale");
    }

    private bool IsRequestCurrent(WorkspaceRequestEpochLease? epochLease)
        => epochLease is null
            || _sessionEnvelopeFilter?.IsCurrent(epochLease) == true;

    private void RejectPayload(RoutedWebRequest request)
        => _reply.PostOperationFailed(
            request.RequestId,
            "Invalid request payload.",
            "BAD_PAYLOAD");

    private Task RejectUnknownAsync(RoutedWebRequest request)
    {
        RejectUnknown(request);
        return Task.CompletedTask;
    }

    private void RejectUnknown(RoutedWebRequest request)
        => _reply.PostOperationFailed(
            request.RequestId,
            "Unknown product data request.",
            "UNKNOWN_TYPE");

    private static void TraceFailure(string operation, string code)
        => Trace.TraceError(DiagnosticEvent.Failure(
            "VibeTable.Desktop.ProductDataRequestController",
            operation,
            code));

    /// <summary>Emits the closed staged failure event; only stage, code, and duration.</summary>
    private void TraceFailure(
        string operation,
        string code,
        string stage,
        double durationMs)
    {
        try
        {
            _traceError(DiagnosticEvent.Failure(
                "VibeTable.Desktop.ProductDataRequestController",
                $"{operation}.{stage}",
                code,
                durationMs));
        }
        catch
        {
            // A diagnostics failure must never replace the product reply.
        }
    }
}
