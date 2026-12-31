using System;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading;
using System.Threading.Tasks;
using VibeTable.Contracts;
using VibeTable.Contracts.Generated;
using VibeTable.Infrastructure.Backend;
using VibeTable.Infrastructure.Rpc;

namespace VibeTable.Desktop.Services;

/// <summary>JSON-RPC adapter for the closed provider-neutral product surface.</summary>
public sealed class JsonRpcProductDataGateway : IProductDataRpcGateway, IHostCommandExportGateway
{
    private static readonly JsonSerializerOptions RequestOptions = new(JsonSerializerDefaults.Web);
    private static readonly JsonSerializerOptions JsonOptions =
        new(JsonSerializerDefaults.Web)
        {
            UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
            RespectNullableAnnotations = true,
            RespectRequiredConstructorParameters = true,
            DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        };
    private readonly JsonRpcClient? _client;
    private readonly HostProductRpcInvoker? _hostInvoker;
    private bool _disposed;

    public JsonRpcProductDataGateway(JsonRpcClient client)
    {
        _client = client ?? throw new ArgumentNullException(nameof(client));
        _client.NotificationReceived += OnNotification;
    }

    internal JsonRpcProductDataGateway(HostProductRpcInvoker hostInvoker)
    {
        _hostInvoker = hostInvoker ?? throw new ArgumentNullException(nameof(hostInvoker));
        _client = hostInvoker.Client;
        _hostInvoker.TaskOwner.TaskChanged += OnHostTaskChanged;

    }

    internal PluginDataIoPort CapturePluginDataIo()
        => (_hostInvoker ?? throw new InvalidOperationException("Host binding is required.")).CapturePluginDataIo();

    internal HostSessionFileBroker EnableHostFiles()
        => (_hostInvoker ?? throw new InvalidOperationException("Host binding is required.")).EnableHostFiles();

    /// <summary>
    /// Host-registered task kinds; unknown without a Host binding. Read-only
    /// admission uses this instead of trusting renderer-supplied kinds.
    /// </summary>
    internal bool TryGetRegisteredTaskKind(string taskId, out string kind)
    {
        if (_hostInvoker is not null)
            return _hostInvoker.TryGetRegisteredTaskKind(taskId, out kind);
        kind = "";
        return false;
    }

    public event Action<JsonElement>? TaskChanged;

    public Task<PastePlan> PreviewPasteAsync(PreviewPasteRpcParams parameters, CancellationToken token)
        => InvokePaste<PreviewPasteRpcParams, PastePlan>("table.previewPaste", parameters, token);

    public Task<ApplyPasteResult> ApplyPasteAsync(ApplyPasteRpcParams parameters, CancellationToken token)
        => InvokePaste<ApplyPasteRpcParams, ApplyPasteResult>("table.applyPaste", parameters, token);

    private Task<TResult> InvokePaste<TParams, TResult>(string method, TParams parameters, CancellationToken token)
        where TParams : notnull
        where TResult : notnull
    {
        if (_hostInvoker is null)
            throw new InvalidOperationException("Paste requires the bound Go authority route.");
        return InvokeStrict<TParams, TResult>(method, parameters, token);
    }

    Task<JsonElement> IHostCommandExportGateway.ExecuteExportAsync(JsonElement parameters, CancellationToken token)
        => (_hostInvoker ?? throw new InvalidOperationException("Host binding is required."))
            .ExecuteExportAsync(parameters, token);

    internal Task<JsonElement> ReadLegacyLayoutSnapshotAsync(string collection, string afterRecordId, int recordOffset, CancellationToken token)
        => (_hostInvoker ?? throw new InvalidOperationException("Host binding is required."))
            .InvokeAsync("legacyLayout.snapshot", JsonSerializer.SerializeToElement(new { collection, afterRecordId, recordOffset }), token);


    internal Task<JsonElement> ReadPluginPreservationAsync(string projectKey, string pluginId,
        string installationId, int installationRevision, string afterRecordId, int recordOffset, string snapshotRevision, CancellationToken token)
        => (_hostInvoker ?? throw new InvalidOperationException("Host binding is required."))
            .InvokeAsync("pluginPreservation.snapshot", JsonSerializer.SerializeToElement(new
                { projectKey, pluginId, installationId, installationRevision, afterRecordId, recordOffset, snapshotRevision }), token);

    public Task<JsonElement> DescribeFieldSettingsAsync(JsonElement p, CancellationToken t)
        => InvokeStrictElement<FieldSettingsDescribeResultV2>("field.settings.describe", p, t);
    public Task<JsonElement> PlanFieldChangeAsync(JsonElement p, CancellationToken t)
        => InvokeStrictElement<FieldChangePlanV2>("field.change.plan", p, t);
    public Task<JsonElement> ApplyFieldChangeAsync(JsonElement p, CancellationToken t)
        => InvokeStrictElement<FieldApplyReceiptV2>("field.change.apply", p, t);
    public Task<JsonElement> GetFieldChangeStatusAsync(JsonElement p, CancellationToken t)
        => InvokeStrictElement<FieldMigrationStatusV2>("field.change.status", p, t);
    public Task<JsonElement> CancelFieldChangeAsync(JsonElement p, CancellationToken t)
        => InvokeStrictElement<FieldMigrationStatusV2>("field.change.cancel", p, t);
    public Task<JsonElement> ListRecycledFieldsAsync(JsonElement p, CancellationToken t)
        => InvokeStrictElement<FieldRecycleBinResultV2>("field.recycleBin.list", p, t);
    public Task<JsonElement> CreateTableAsync(JsonElement p, CancellationToken t)
        => InvokeStrictElement<SchemaTableCreateReceiptV2>("schema.table.create", p, t);
    public Task<JsonElement> DeleteSchemaAsync(JsonElement p, CancellationToken t) => Invoke("schema.delete", p, t);
    public Task<JsonElement> ListTablesAsync(JsonElement p, CancellationToken t) => Invoke("schema.list", p, t);
    public Task<JsonElement> GetTableSchemaAsync(JsonElement p, CancellationToken t)
        => InvokeStrictElement<SchemaSnapshotV2>("schema.getTable", p, t);
    public Task<JsonElement> LoadContentProfileAsync(JsonElement p, CancellationToken t) => Invoke("contentProfile.load", p, t);
    public Task<JsonElement> CommitContentProfileAsync(JsonElement p, CancellationToken t) => Invoke("contentProfile.commit", p, t);
    public Task<JsonElement> DeleteContentProfileAsync(JsonElement p, CancellationToken t) => Invoke("contentProfile.delete", p, t);
    public Task<JsonElement> ListRecordDocumentLinksAsync(JsonElement p, CancellationToken t) => Invoke("recordDocumentLink.list", p, t);
    public Task<JsonElement> ListRecordDocumentLinksByDocumentAsync(JsonElement p, CancellationToken t) => Invoke("recordDocumentLink.listByDocument", p, t);
    public Task<JsonElement> CommitRecordDocumentLinkAsync(JsonElement p, CancellationToken t) => Invoke("recordDocumentLink.commit", p, t);
    public Task<JsonElement> PreviewDocumentMatchesAsync(JsonElement p, CancellationToken t) => Invoke("recordDocumentLink.previewMatches", p, t);
    public Task<JsonElement> ApplyDocumentMatchesAsync(JsonElement p, CancellationToken t) => Invoke("recordDocumentLink.applyMatches", p, t);
    public Task<JsonElement> RepairRecordDocumentLinkAsync(JsonElement p, CancellationToken t) => Invoke("recordDocumentLink.repair", p, t);
    public Task<JsonElement> DeleteRecordDocumentLinkAsync(JsonElement p, CancellationToken t) => Invoke("recordDocumentLink.delete", p, t);
    public Task<JsonElement> ListMaterialGroupsByDocumentAsync(JsonElement p, CancellationToken t) => Invoke("materialGroup.listByDocument", p, t);
    public Task<JsonElement> CommitMaterialGroupAsync(JsonElement p, CancellationToken t) => Invoke("materialGroup.commit", p, t);
    public Task<JsonElement> DeleteMaterialGroupAsync(JsonElement p, CancellationToken t) => Invoke("materialGroup.delete", p, t);
    public Task<JsonElement> QueryPageAsync(JsonElement p, CancellationToken t) => Invoke("query.page", p, t);
    public Task<JsonElement> OpenQueryCursorAsync(JsonElement p, CancellationToken t) => Invoke("query.cursorOpen", p, t);
    public Task<JsonElement> OpenSelectionProjectionAsync(JsonElement p, CancellationToken t) =>
        Invoke("query.selectionOpen", p, t);
    public Task<JsonElement> FetchQueryCursorAsync(JsonElement p, CancellationToken t) => Invoke("query.cursorFetch", p, t);
    public Task<JsonElement> QueryViewAsync(JsonElement p, CancellationToken t) => Invoke("query.view", p, t);
    public Task<JsonElement> ReadRowsAsync(JsonElement p, CancellationToken t) => Invoke("query.readRows", p, t);
    public Task<JsonElement> ValidateSnapshotAsync(JsonElement p, CancellationToken t) => Invoke("query.validateSnapshot", p, t);
    public Task<JsonElement> PreviewMutationAsync(JsonElement p, CancellationToken t) => Invoke("mutation.preview", p, t);
    public Task<JsonElement> ApplyMutationAsync(JsonElement p, CancellationToken t) => Invoke("mutation.apply", p, t);
    public Task<JsonElement> ValidateFormulaAsync(JsonElement p, CancellationToken t) => Invoke("formula.validate", p, t);
    public Task<JsonElement> ValidateFormulaDraftAsync(JsonElement p, CancellationToken t) => Invoke("formula.draft.validate", p, t);
    public Task<JsonElement> PreviewFormulaAsync(JsonElement p, CancellationToken t) => Invoke("formula.preview", p, t);
    public Task<JsonElement> ListAttachmentRefsAsync(JsonElement p, CancellationToken t) => Invoke("file.list", p, t);
    public Task<JsonElement> ApplyHostAttachmentChangeAsync(JsonElement p, CancellationToken t)
        => Invoke("file.applyHostChange", p, t);
    public Task<JsonElement> SaveAttachmentToHostAsync(JsonElement p, CancellationToken t)
        => Invoke("file.saveHostFile", p, t);
    public Task<HistoryPage> ReadHistoryAsync(ReadChangeSetsParams p, CancellationToken t)
        => InvokeStrict<ReadChangeSetsParams, HistoryPage>("history.read", p, t);
    public Task<RestorePreview> PreviewHistoryRestoreAsync(PreviewRestoreParams p, CancellationToken t)
        => InvokeStrict<PreviewRestoreParams, RestorePreview>("history.previewRestore", p, t);
    public Task<RestoreResult> ApplyHistoryRestoreAsync(ApplyRestoreParams p, CancellationToken t)
        => InvokeStrict<ApplyRestoreParams, RestoreResult>("history.applyRestore", p, t);
    public Task<JsonElement> ReconcileAsync(JsonElement p, CancellationToken t) => Invoke("events.reconcile", p, t);
    public Task<JsonElement> ListPresetsAsync(JsonElement p, CancellationToken t) => Invoke("preset.list", p, t);
    public Task<JsonElement> SavePresetAsync(JsonElement p, CancellationToken t) => Invoke("preset.save", p, t);
    public Task<JsonElement> DeletePresetAsync(JsonElement p, CancellationToken t) => Invoke("preset.delete", p, t);
    public Task<JsonElement> ListVersionsAsync(JsonElement p, CancellationToken t) => Invoke("version.list", p, t);
    public Task<JsonElement> CreateVersionAsync(JsonElement p, CancellationToken t) => Invoke("version.create", p, t);
    public Task<JsonElement> SaveVersionAsync(JsonElement p, CancellationToken t) => Invoke("version.save", p, t);
    public Task<JsonElement> CompareVersionAsync(JsonElement p, CancellationToken t) => Invoke("version.compare", p, t);
    public Task<JsonElement> PromoteVersionAsync(JsonElement p, CancellationToken t) => Invoke("version.promote", p, t);
    public Task<JsonElement> DeleteVersionAsync(JsonElement p, CancellationToken t) => Invoke("version.delete", p, t);
    public Task<JsonElement> RegisterImportSourceAsync(JsonElement p, CancellationToken t) => Invoke("path.registerImportSource", p, t);
    public Task<JsonElement> RegisterExportTargetAsync(JsonElement p, CancellationToken t) => Invoke("path.registerExportTarget", p, t);
    public Task<JsonElement> PreviewImportAsync(JsonElement p, CancellationToken t) => Invoke("data.previewImport", p, t);
    public Task<JsonElement> ApplyImportAsync(JsonElement p, CancellationToken t) => Invoke("data.applyImport", p, t);
    public Task<JsonElement> GetImportHistoryAsync(JsonElement p, CancellationToken t) => Invoke("data.importHistory", p, t);
    public Task<JsonElement> ExportAsync(JsonElement p, CancellationToken t) => Invoke("data.export", p, t);
    public Task<JsonElement> CreateTaskAsync(JsonElement p, CancellationToken t) => Invoke("task.create", p, t);
    public Task<JsonElement> CancelTaskAsync(JsonElement p, CancellationToken t) => Invoke("task.cancel", p, t);
    public Task<JsonElement> GetTaskStatusAsync(JsonElement p, CancellationToken t) => Invoke("task.status", p, t);
    public Task<JsonElement> DescribeSchemaAsync(JsonElement p, CancellationToken t) => Invoke("schema.describe", p, t);
    public Task<JsonElement> SearchRelationTargetsAsync(JsonElement p, CancellationToken t) => Invoke("relation.searchTargets", p, t);
    public Task<JsonElement> CreateRelationTargetAsync(JsonElement p, CancellationToken t) => Invoke("relation.createTarget", p, t);
    public Task<JsonElement> UpdateSingleRelationAsync(JsonElement p, CancellationToken t) => Invoke("relation.updateSingle", p, t);
    public Task<JsonElement> PreviewRelationDeltaAsync(JsonElement p, CancellationToken t) => Invoke("relation.previewDelta", p, t);
    public Task<JsonElement> ApplyRelationDeltaAsync(JsonElement p, CancellationToken t) => Invoke("relation.applyDelta", p, t);
    public Task<JsonElement> PreviewLookupDraftAsync(JsonElement p, CancellationToken t) => Invoke("lookup.draft.preview", p, t);
    public Task<JsonElement> ListLookupsAsync(JsonElement p, CancellationToken t) => Invoke("lookup.list", p, t);
    public Task<JsonElement> QueryLookupsAsync(JsonElement p, CancellationToken t) => Invoke("lookup.query", p, t);
    public Task<JsonElement> ReadLookupValuePageAsync(JsonElement p, CancellationToken t) => Invoke("lookup.valuePage", p, t);

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        if (_client is not null)
            _client.NotificationReceived -= OnNotification;
        if (_hostInvoker is not null)
            _hostInvoker.TaskOwner.TaskChanged -= OnHostTaskChanged;
        _hostInvoker?.Dispose();
    }

    private Task<JsonElement> Invoke(string method, JsonElement parameters, CancellationToken token)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        token.ThrowIfCancellationRequested();
        return _hostInvoker?.InvokeAsync(method, parameters, token)
            ?? (_client ?? throw new BackendUnavailableException(
                "The Python Product RPC binding is unavailable."))
                .InvokeAsync<JsonElement, JsonElement>(method, parameters, token);
    }

    internal Task<JsonElement> InvokePluginCatalogAsync(string method, JsonElement parameters, CancellationToken token)
    {
        if (method is not ("plugin.listCatalog" or "plugin.listAudit" or "plugin.listAuditPage"
            or "plugin.listPendingCleanup" or "plugin.setEnabled" or "plugin.fieldProtection.list"
            or "plugin.fieldProtection.describe" or "plugin.fieldProtection.enable" or "plugin.fieldProtection.release"))
            throw new ArgumentException("Unknown plugin catalog method.", nameof(method));
        return (_hostInvoker ?? throw new InvalidOperationException("Plugin catalog requires the bound Go authority."))
            .InvokeAsync(method, parameters, token);
    }

    internal Task<TResult> InvokeDashboardAsync<TParams, TResult>(
        string method, TParams parameters, CancellationToken token)
        where TParams : notnull
        where TResult : notnull
    {
        if (method is not ("insights.listDashboards" or "insights.readDashboardWorkspace"
            or "insights.saveDashboardDraft" or "insights.deleteDashboardWorkspace"
            or "insights.executeDashboardQuery" or "insights.dashboardQueryLimits"
            or "insights.panelManifest"))
            throw new ArgumentException("Unknown Dashboard method.", nameof(method));
        return InvokeStrict<TParams, TResult>(method, parameters, token);
    }
    private async Task<TResult> InvokeStrict<TParams, TResult>(
        string method,
        TParams parameters,
        CancellationToken token)
        where TParams : notnull
        where TResult : notnull
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        token.ThrowIfCancellationRequested();
        JsonElement response = await Invoke(
                method, JsonSerializer.SerializeToElement(parameters, RequestOptions), token)
            .ConfigureAwait(false);
        try
        {
            TResult result = response.Deserialize<TResult>(JsonOptions)
                ?? throw new JsonException(
                    $"Product RPC '{method}' returned null.");
            if (!SchemaV2Contract.ValidateResult(result, out string reason))
            {
                throw new JsonException(
                    $"Product RPC '{method}' returned an invalid Schema v2 result: {reason}.");
            }
            return result;
        }
        catch (JsonException exception)
        {
            throw new InvalidOperationException(
                $"Product RPC '{method}' returned an invalid response.",
                exception);
        }
    }

    private async Task<JsonElement> InvokeStrictElement<TResult>(
        string method,
        JsonElement parameters,
        CancellationToken token)
        where TResult : notnull
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        token.ThrowIfCancellationRequested();
        JsonElement response = await Invoke(
            method,
            parameters,
            token).ConfigureAwait(false);
        try
        {
            TResult result = response.Deserialize<TResult>(JsonOptions)
                ?? throw new JsonException(
                    $"Product RPC '{method}' returned null.");
            if (!SchemaV2Contract.ValidateResult(result, out string reason))
            {
                throw new JsonException(
                    $"Product RPC '{method}' returned an invalid Schema v2 result: {reason}.");
            }
            // Return the validated wire object unchanged. Re-serializing the
            // typed DTO with nullable-member suppression drops required
            // explicit-null members such as definition/before/error.
            return response.Clone();
        }
        catch (JsonException exception)
        {
            throw new InvalidOperationException(
                $"Product RPC '{method}' returned an invalid response.",
                exception);
        }
    }

    private void OnHostTaskChanged(JsonElement notification)
    {
        if (!_disposed) TaskChanged?.Invoke(notification);
    }
    private void OnNotification(string method, JsonElement parameters)
    {
        if (_disposed) return;
        if (_hostInvoker is not null) return;
        if (string.Equals(method, "task.changed", StringComparison.Ordinal)
            && parameters.ValueKind == JsonValueKind.Object
            && parameters.TryGetProperty("contractVersion", out var contractVersion)
            && contractVersion.GetString() == "2.0"
            && parameters.TryGetProperty("topic", out var topic)
            && topic.GetString() == "task.changed"
            && parameters.TryGetProperty("taskType", out var taskType)
            && taskType.ValueKind == JsonValueKind.String
            && taskType.GetString() is ("import" or "export"))
        {
            TaskChanged?.Invoke(parameters.Clone());
        }
    }
}
