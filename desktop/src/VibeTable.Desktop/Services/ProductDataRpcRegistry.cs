using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace VibeTable.Desktop.Services;

internal enum ProductRpcCapabilityCatalog
{
    Product,
    Workspace,
}

internal sealed record ProductDataRpcEndpoint(
    string Type,
    Func<JsonElement, bool> IsValidPayload,
    Func<IProductDataRpcGateway, JsonElement, CancellationToken, Task<JsonElement>> InvokeAsync,
    bool MutatesWorkspace = false,
    Func<JsonElement, bool>? ReadOnlyPayload = null,
    string? ReadOnlyTaskKind = null,
    ProtectionSnapshotPolicy? ProtectionPolicy = null,
    ProductRpcCapabilityCatalog CapabilityCatalog = ProductRpcCapabilityCatalog.Product,
    string? ProtectionRejectionCode = null)
{
    /// <summary>
    /// Whether this payload keeps the mutating admission, judging the payload
    /// read-only lane only. The Host-registered task kind lane in
    /// <see cref="ReadOnlyTaskKind"/> is evaluated by the request controller
    /// with its captured gateway, not here.
    /// </summary>
    internal bool MutatesWorkspaceFor(JsonElement payload)
        => MutatesWorkspace && ReadOnlyPayload?.Invoke(payload) != true;
}

/// <summary>
/// Closed renderer-to-product dispatch table. The renderer chooses a complete
/// product use case, never a backend method name or provider credential.
/// </summary>
internal static class ProductDataRpcRegistry
{
    private const int MaxPayloadDepth = 32;
    private const int MaxPayloadNodes = 10_000;
    private static readonly ProductDataRpcEndpoint[] RegisteredEndpoints =
    [
        new("field.settings.describe", p => Safe(p)
            && HasOnlyProperties(p, "tableId", "fieldId")
            && HasString(p, "tableId")
            && HasOptionalString(p, "fieldId"),
            (g, p, t) => g.DescribeFieldSettingsAsync(p, t)),
        new("field.change.plan", p => Safe(p)
            && FieldChangePayloadContract.IsValidPlanRequest(p),
            (g, p, t) => g.PlanFieldChangeAsync(p, t),
            MutatesWorkspace: true,
            ProtectionPolicy: ProtectionSnapshotPolicy.FieldChangePlan),
        new("field.change.apply", p => Safe(p)
            && FieldChangePayloadContract.IsValidApplyRequest(p),
            (g, p, t) => g.ApplyFieldChangeAsync(p, t),
            MutatesWorkspace: true,
            ProtectionPolicy: ProtectionSnapshotPolicy.FieldChangeApply),
        new("field.change.status", p => Safe(p)
            && HasExactProperties(p, "jobId")
            && HasString(p, "jobId"),
            (g, p, t) => g.GetFieldChangeStatusAsync(p, t)),
        new("field.change.cancel", p => Safe(p)
            && HasExactProperties(p, "jobId")
            && HasString(p, "jobId"),
            (g, p, t) => g.CancelFieldChangeAsync(p, t),
            MutatesWorkspace: true),
        new("field.recycleBin.list", p => Safe(p)
            && HasExactProperties(p, "tableId")
            && HasString(p, "tableId"),
            (g, p, t) => g.ListRecycledFieldsAsync(p, t)),
        new("relation.inspectPair", p => Safe(p)
            && HasOnlyProperties(p, "tableId", "fieldId", "limit", "cursor")
            && HasStrings(p, "tableId", "fieldId")
            && (!p.TryGetProperty("limit", out var limit)
                || limit.ValueKind == JsonValueKind.Number
                && limit.TryGetInt32(out int count) && count is >= 1 and <= 200)
            && (!p.TryGetProperty("cursor", out var cursor)
                || cursor.ValueKind is JsonValueKind.Object or JsonValueKind.Null),
            (_, _, _) => Task.FromException<JsonElement>(
                new InvalidOperationException("Relation inspection requires the Go authority route."))),
        new("lookup.list", p => Safe(p)
            && HasExactProperties(p, "collection") && HasString(p, "collection"),
            (g, p, t) => g.ListLookupsAsync(p, t)),
        new("schema.describe", p => Safe(p)
            && HasExactProperties(p, "collection", "requestGeneration", "accepts")
            && HasString(p, "collection") && HasNumber(p, "requestGeneration") && HasArray(p, "accepts"),
            (g, p, t) => g.DescribeSchemaAsync(p, t)),
        new("schema.getTable", p => Safe(p) && HasExactProperties(p, "tableId") && HasString(p, "tableId"),
            (g, p, t) => g.GetTableSchemaAsync(p, t)),
        new("contentProfile.load", p => Safe(p)
            && HasExactProperties(p, "tableId") && HasString(p, "tableId"),
            (g, p, t) => g.LoadContentProfileAsync(p, t)),
        new("contentProfile.commit", p => Safe(p)
            && HasExactProperties(p, "profile", "expectedRevision", "idempotencyKey")
            && HasObject(p, "profile") && HasNullableString(p, "expectedRevision")
            && HasString(p, "idempotencyKey"),
            (g, p, t) => g.CommitContentProfileAsync(p, t),
            MutatesWorkspace: true,
            ProtectionPolicy: ProtectionSnapshotPolicy.AlwaysSideEffectOnly),
        new("contentProfile.delete", p => Safe(p)
            && HasExactProperties(p, "tableId", "expectedRevision", "idempotencyKey")
            && HasStrings(p, "tableId", "expectedRevision", "idempotencyKey"),
            (g, p, t) => g.DeleteContentProfileAsync(p, t),
            MutatesWorkspace: true,
            ProtectionPolicy: ProtectionSnapshotPolicy.AlwaysSideEffectOnly),
        new("recordDocumentLink.list", p => Safe(p)
            && HasExactProperties(p, "tableId", "recordId")
            && HasStrings(p, "tableId", "recordId"),
            (g, p, t) => g.ListRecordDocumentLinksAsync(p, t)),
        new("recordDocumentLink.listByDocument", IsDocumentReferencePage,
            (g, p, t) => g.ListRecordDocumentLinksByDocumentAsync(p, t)),
        new("recordDocumentLink.previewMatches", p => Safe(p) && IsDocumentMatchPreview(p),
            (g, p, t) => g.PreviewDocumentMatchesAsync(p, t)),
        new("recordDocumentLink.applyMatches", IsDocumentMatchBatch,
            (g, p, t) => g.ApplyDocumentMatchesAsync(p, t),
            MutatesWorkspace: true,
            ProtectionPolicy: ProtectionSnapshotPolicy.AlwaysSideEffectOnly,
            ProtectionRejectionCode: "MATCH_PROTECTION_FAILED"),
        new("recordDocumentLink.commit", p => Safe(p)
            && HasExactProperties(p, "link", "expectedRevision", "idempotencyKey")
            && HasObject(p, "link") && HasNullableString(p, "expectedRevision")
            && HasString(p, "idempotencyKey"),
            (g, p, t) => g.CommitRecordDocumentLinkAsync(p, t),
            MutatesWorkspace: true,
            ProtectionPolicy: ProtectionSnapshotPolicy.AlwaysSideEffectOnly),
        new("recordDocumentLink.repair", p => Safe(p)
            && (p.TryGetProperty("revisionId", out _)
                ? HasExactProperties(p, "linkId", "documentId", "revisionId", "expectedRevision", "idempotencyKey")
                    && HasNullableString(p, "revisionId")
                : HasExactProperties(p, "linkId", "documentId", "expectedRevision", "idempotencyKey"))
            && HasStrings(
                p, "linkId", "documentId", "expectedRevision", "idempotencyKey"),
            (g, p, t) => g.RepairRecordDocumentLinkAsync(p, t),
            MutatesWorkspace: true,
            ProtectionPolicy: ProtectionSnapshotPolicy.AlwaysSideEffectOnly),
        new("recordDocumentLink.delete", p => Safe(p)
            && HasExactProperties(p, "linkId", "expectedRevision", "idempotencyKey")
            && HasStrings(p, "linkId", "expectedRevision", "idempotencyKey"),
            (g, p, t) => g.DeleteRecordDocumentLinkAsync(p, t),
            MutatesWorkspace: true,
            ProtectionPolicy: ProtectionSnapshotPolicy.AlwaysSideEffectOnly),
        new("materialGroup.listByDocument", p => Safe(p) && MaterialGroupPayloadContract.IsValidPage(p),
            (g, p, t) => g.ListMaterialGroupsByDocumentAsync(p, t)),
        new("materialGroup.commit", p => Safe(p) && MaterialGroupPayloadContract.IsValidCommit(p),
            (g, p, t) => g.CommitMaterialGroupAsync(p, t),
            MutatesWorkspace: true,
            ProtectionPolicy: ProtectionSnapshotPolicy.AlwaysSideEffectOnly),
        new("materialGroup.delete", p => Safe(p) && MaterialGroupPayloadContract.IsValidDelete(p),
            (g, p, t) => g.DeleteMaterialGroupAsync(p, t),
            MutatesWorkspace: true,
            ProtectionPolicy: ProtectionSnapshotPolicy.AlwaysSideEffectOnly),
        new("query.page", p => Safe(p) && HasString(p, "tableId") && HasObject(p, "query"),
            (g, p, t) => g.QueryPageAsync(p, t)),
        new("query.cursorOpen", p => Safe(p) && HasExactProperties(p, "tableId", "query")
            && HasString(p, "tableId") && HasObject(p, "query"),
            (g, p, t) => g.OpenQueryCursorAsync(p, t)),
        new("query.cursorFetch", p => Safe(p) && HasExactProperties(p, "cursor")
            && HasString(p, "cursor"),
            (g, p, t) => g.FetchQueryCursorAsync(p, t)),
        new("query.validateSnapshot", p => Safe(p)
            && HasOnlyProperties(p, "snapshot", "currentQuery")
            && HasObject(p, "snapshot")
            && (!p.TryGetProperty("currentQuery", out _) || HasObject(p, "currentQuery")),
            (g, p, t) => g.ValidateSnapshotAsync(p, t)),
        new("query.view", p => Safe(p) && HasExactProperties(p, "tableId", "view")
            && HasString(p, "tableId") && HasObject(p, "view"),
            (g, p, t) => g.QueryViewAsync(p, t)),
        new("mutation.preview", p => Safe(p) && HasString(p, "tableId") && HasArray(p, "operations"),
            (g, p, t) => g.PreviewMutationAsync(p, t)),
        new("mutation.apply", p => Safe(p) && HasString(p, "tableId") && HasArray(p, "operations"),
            (g, p, t) => g.ApplyMutationAsync(p, t),
            MutatesWorkspace: true),
        new("data.previewImport", p => Safe(p) && HasStrings(p, "grantId", "collection", "schemaRevision"),
            (g, p, t) => g.PreviewImportAsync(p, t)),
        new("data.applyImport", p => Safe(p) && HasStrings(p, "grantId", "collection", "token"),
            (g, p, t) => g.ApplyImportAsync(p, t),
            MutatesWorkspace: true,
            ProtectionPolicy: ProtectionSnapshotPolicy.AlwaysSideEffectOnly),
        new("data.importHistory", p => Safe(p) && HasExactProperties(p),
            (g, p, t) => g.GetImportHistoryAsync(p, t)),
        new("data.export", p => Safe(p) && HasStrings(p, "grantId", "collection") && HasObject(p, "query"),
            (g, p, t) => g.ExportAsync(p, t)),
        new("task.create", p => Safe(p) && HasString(p, "kind") && HasObject(p, "params"),
            (g, p, t) => g.CreateTaskAsync(p, t),
            MutatesWorkspace: true,
            ReadOnlyPayload: p => p.TryGetProperty("kind", out JsonElement kind)
                && kind.ValueKind == JsonValueKind.String
                && kind.GetString() == "data.previewImport"
                && p.TryGetProperty("params", out JsonElement taskParams)
                && taskParams.ValueKind == JsonValueKind.Object
                && HasStrings(taskParams, "grantId", "collection", "schemaRevision"),
            ProtectionPolicy: ProtectionSnapshotPolicy.AlwaysSideEffectOnly),
        new("task.cancel", p => Safe(p) && HasString(p, "taskId"),
            (g, p, t) => g.CancelTaskAsync(p, t),
            MutatesWorkspace: true,
            ReadOnlyTaskKind: "data.previewImport"),
        new("task.status", p => Safe(p) && HasString(p, "taskId"),
            (g, p, t) => g.GetTaskStatusAsync(p, t)),
        new("formula.validate", p => Safe(p)
            && HasExactProperties(p, "tableId", "field")
            && HasString(p, "tableId") && HasObject(p, "field"),
            (g, p, t) => g.ValidateFormulaAsync(p, t)),
        new("formula.draft.validate", p => Safe(p)
            && HasStrings(p, "tableId", "displaySource")
            && HasOnlyProperties(p, "tableId", "displaySource", "authorDocument", "restoreSource")
            && (!p.TryGetProperty("authorDocument", out var authorDocument)
                || authorDocument.ValueKind == JsonValueKind.Object)
            && (!p.TryGetProperty("restoreSource", out var restoreSource)
                || restoreSource.ValueKind is JsonValueKind.True or JsonValueKind.False)
            && !(HasTrue(p, "restoreSource") && p.TryGetProperty("authorDocument", out _)),
            (g, p, t) => g.ValidateFormulaDraftAsync(p, t)),
        new("formula.preview", p => Safe(p)
            && HasExactProperties(p, "tableId", "field", "row", "changedFieldIds")
            && HasString(p, "tableId") && HasObject(p, "field")
            && HasObject(p, "row") && HasArray(p, "changedFieldIds"),
            (g, p, t) => g.PreviewFormulaAsync(p, t)),
        new("file.list", p => Safe(p) && HasStrings(p, "tableId", "recordId", "fieldId"),
            (g, p, t) => g.ListAttachmentRefsAsync(p, t)),
        new("events.reconcile", p => Safe(p) && HasStrings(p, "tableId", "schemaRevision", "dataRevision"),
            (g, p, t) => g.ReconcileAsync(p, t)),
        new("settings.readWorkCalendar", WorkCalendarPayloadContract.IsValidRead,
            (_, _, _) => Task.FromException<JsonElement>(new InvalidOperationException("Work calendar requires Go authority."))),
        new("settings.commitWorkCalendar", WorkCalendarPayloadContract.IsValidCommit,
            (_, _, _) => Task.FromException<JsonElement>(new InvalidOperationException("Work calendar requires Go authority.")),
            MutatesWorkspace: true),
        new("preset.list", p => Safe(p) && HasString(p, "collection"),
            (g, p, t) => g.ListPresetsAsync(p, t)),
        new("preset.save", p => Safe(p)
            && HasExactProperties(
                p, "collection", "name", "view", "presetId", "expectedRevision", "operationId")
            && HasStrings(p, "collection", "name", "operationId")
            && HasObject(p, "view")
            && HasPairedNullableStrings(p, "presetId", "expectedRevision"),
            (g, p, t) => g.SavePresetAsync(p, t),
            MutatesWorkspace: true),
        new("preset.delete", p => Safe(p) && HasStrings(p, "presetId", "expectedRevision", "operationId"),
            (g, p, t) => g.DeletePresetAsync(p, t),
            MutatesWorkspace: true),
        new("version.list", p => Safe(p) && HasStrings(p, "collection", "itemId"),
            (g, p, t) => g.ListVersionsAsync(p, t)),
        new("version.create", p => Safe(p) && HasStrings(p, "collection", "itemId", "operationId"),
            (g, p, t) => g.CreateVersionAsync(p, t),
            MutatesWorkspace: true),
        new("version.save", p => Safe(p) && HasStrings(p, "collection", "itemId", "versionId", "operationId", "expectedRevision") && HasObject(p, "values"),
            (g, p, t) => g.SaveVersionAsync(p, t),
            MutatesWorkspace: true),
        new("version.compare", p => Safe(p) && HasStrings(p, "collection", "itemId", "versionId"),
            (g, p, t) => g.CompareVersionAsync(p, t)),
        new("version.promote", p => Safe(p) && HasStrings(p, "collection", "itemId", "versionId", "mainHash", "operationId", "expectedRevision"),
            (g, p, t) => g.PromoteVersionAsync(p, t),
            MutatesWorkspace: true,
            ProtectionPolicy: ProtectionSnapshotPolicy.AlwaysSideEffectOnly),
        new("version.delete", p => Safe(p) && HasStrings(p, "collection", "itemId", "versionId", "expectedRevision", "operationId"),
            (g, p, t) => g.DeleteVersionAsync(p, t),
            MutatesWorkspace: true),
    ];

    private static readonly IReadOnlyDictionary<string, ProductDataRpcEndpoint> ByType =
        RegisteredEndpoints.ToDictionary(endpoint => endpoint.Type, StringComparer.Ordinal);

    internal static IReadOnlyList<string> RequestTypes { get; } =
        Array.AsReadOnly(RegisteredEndpoints.Select(endpoint => endpoint.Type).ToArray());

    internal static bool Contains(string type) => type is not null && ByType.ContainsKey(type);
    internal static bool TryGet(string type, out ProductDataRpcEndpoint endpoint)
        => ByType.TryGetValue(type, out endpoint!);

    private static bool IsDocumentMatchPreview(JsonElement payload)
        => payload.ValueKind == JsonValueKind.Object
            && HasExactProperties(payload, "recordScope", "fieldId", "recordVersion")
            && HasStrings(payload, "fieldId", "recordVersion")
            && payload.TryGetProperty("recordScope", out var scope)
            && scope.ValueKind == JsonValueKind.Object
            && HasExactProperties(scope, "tableId", "keyword", "filters")
            && HasString(scope, "tableId") && HasArray(scope, "filters")
            && scope.TryGetProperty("keyword", out var keyword) && keyword.ValueKind == JsonValueKind.String;

    private static bool IsDocumentMatchBatch(JsonElement payload)
    {
        if (!Safe(payload)
            || !HasExactProperties(payload, "preview", "fileVersion", "role", "versionMode", "items", "idempotencyKey")
            || !payload.TryGetProperty("preview", out var preview) || !IsDocumentMatchPreview(preview)
            || !HasStrings(payload, "fileVersion", "role", "versionMode", "idempotencyKey")
            || payload.GetProperty("role").GetString() is not ("reference" or "source" or "supporting" or "output")
            || payload.GetProperty("versionMode").GetString() is not ("follow" or "pinned")
            || !payload.TryGetProperty("items", out var items) || items.ValueKind != JsonValueKind.Array
            || items.GetArrayLength() is < 1 or > 100)
        {
            return false;
        }
        var records = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in items.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object
                || !HasExactProperties(item, "recordId", "documentId", "revisionId")
                || !HasStrings(item, "recordId", "documentId", "revisionId")
                || !records.Add(item.GetProperty("recordId").GetString()!))
            {
                return false;
            }
        }
        return true;
    }

    private static bool IsDocumentReferencePage(JsonElement payload)
    {
        if (!Safe(payload) || !HasString(payload, "documentId")
            || !payload.TryGetProperty("offset", out var offset) || offset.ValueKind != JsonValueKind.Number
            || !offset.TryGetInt32(out int start) || start < 0
            || !payload.TryGetProperty("limit", out var limit) || limit.ValueKind != JsonValueKind.Number
            || !limit.TryGetInt32(out int count) || count is < 1 or > 100)
        {
            return false;
        }
        int size = 3;
        if (payload.TryGetProperty("versionScope", out var scope))
        {
            if (scope.ValueKind != JsonValueKind.Null
                && (scope.ValueKind != JsonValueKind.String || scope.GetString() is not ("all" or "follow" or "pinned")))
            {
                return false;
            }
            size++;
        }
        if (payload.TryGetProperty("detailTableId", out _) || payload.TryGetProperty("detailFieldId", out _))
        {
            if (!HasPairedNullableStrings(payload, "detailTableId", "detailFieldId")) return false;
            size += 2;
        }
        // Every counted key was required above. Reject extra or duplicate keys as well.
        return payload.EnumerateObject().Count() == size;
    }

    private static bool Safe(JsonElement payload)
    {
        if (payload.ValueKind != JsonValueKind.Object) return false;
        int nodes = 0;
        return SafeValue(payload, depth: 0, ref nodes);
    }

    private static bool SafeValue(JsonElement value, int depth, ref int nodes)
    {
        if (depth > MaxPayloadDepth || ++nodes > MaxPayloadNodes)
        {
            return false;
        }
        if (value.ValueKind == JsonValueKind.Object)
        {
            foreach (var property in value.EnumerateObject())
            {
                if (property.Name is "sessionSecret" or "accessToken" or "refreshToken"
                    or "password" or "pocketBaseToken"
                    || !SafeValue(property.Value, depth + 1, ref nodes))
                {
                    return false;
                }
            }
            return true;
        }
        if (value.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in value.EnumerateArray())
            {
                if (!SafeValue(item, depth + 1, ref nodes))
                {
                    return false;
                }
            }
            return true;
        }
        return value.ValueKind is JsonValueKind.String
            or JsonValueKind.Number
            or JsonValueKind.True
            or JsonValueKind.False
            or JsonValueKind.Null;
    }

    private static bool HasStrings(JsonElement payload, params string[] names)
        => names.All(name => HasString(payload, name));
    private static bool HasString(JsonElement payload, string name)
        => payload.TryGetProperty(name, out var value)
            && value.ValueKind == JsonValueKind.String
            && !string.IsNullOrWhiteSpace(value.GetString());
    private static bool HasNumber(JsonElement payload, string name)
        => payload.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number;
    private static bool HasArray(JsonElement payload, string name)
        => payload.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Array;
    private static bool HasObject(JsonElement payload, string name)
        => payload.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Object;
    private static bool HasTrue(JsonElement payload, string name)
        => payload.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.True;
    private static bool HasOptionalString(JsonElement payload, string name)
        => !payload.TryGetProperty(name, out var value)
            || value.ValueKind == JsonValueKind.String;
    private static bool HasNullableString(JsonElement payload, string name)
        => payload.TryGetProperty(name, out var value)
            && value.ValueKind is JsonValueKind.String or JsonValueKind.Null;
    private static bool HasPairedNullableStrings(JsonElement payload, string left, string right)
    {
        if (!payload.TryGetProperty(left, out var leftValue)
            || !payload.TryGetProperty(right, out var rightValue))
        {
            return false;
        }
        if (leftValue.ValueKind == JsonValueKind.Null || rightValue.ValueKind == JsonValueKind.Null)
        {
            return leftValue.ValueKind == JsonValueKind.Null && rightValue.ValueKind == JsonValueKind.Null;
        }
        return HasString(payload, left) && HasString(payload, right);
    }
    private static bool HasOnlyProperties(JsonElement payload, params string[] names)
    {
        var allowed = new HashSet<string>(names, StringComparer.Ordinal);
        return payload.EnumerateObject().All(property => allowed.Contains(property.Name));
    }
    private static bool HasExactProperties(JsonElement payload, params string[] names)
    {
        var expected = new HashSet<string>(names, StringComparer.Ordinal);
        int count = 0;
        foreach (var property in payload.EnumerateObject())
        {
            count++;
            if (!expected.Contains(property.Name))
            {
                return false;
            }
        }
        return count == expected.Count;
    }
}
