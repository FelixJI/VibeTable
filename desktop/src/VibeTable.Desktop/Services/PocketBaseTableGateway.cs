using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Linq;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using VibeTable.Contracts;
using VibeTable.Infrastructure.Diagnostics;
using VibeTable.Infrastructure.Rpc;

namespace VibeTable.Desktop.Services;

/// <summary>
/// Adapts the established workspace use cases to the closed PocketBase product
/// RPC surface. The adapter never accepts an endpoint, credential, provider
/// collection type, or arbitrary backend method from the renderer.
/// </summary>
public sealed class PocketBaseTableGateway : ITableRpcGateway, IDisposable
{
    private static readonly Regex RevisionPattern =
        new("^data_([0-9]+)$", RegexOptions.CultureInvariant);
    private static readonly Regex SchemaRevisionPattern =
        new("^schema_([0-9]+)$", RegexOptions.CultureInvariant);
    private static readonly JsonSerializerOptions JsonOptions =
        new(JsonSerializerDefaults.Web);

    private readonly IProductDataRpcGateway _product;
    private readonly ConcurrentDictionary<string, JsonElement> _schemas = new();
    private bool _disposed;

    public PocketBaseTableGateway(
        IProductDataRpcGateway product)
    {
        _product = product ?? throw new ArgumentNullException(nameof(product));
    }

    public async Task<DatabaseOpenResult> OpenDatabaseAsync(
        string path,
        CancellationToken token)
    {
        var summary = await ReadTableSummaryAsync(token).ConfigureAwait(false);
        return new DatabaseOpenResult(
            summary.Tables,
            summary.Views,
            summary.DisplayNames);
    }

    public Task<TableSummary> ListTablesAsync(CancellationToken token)
        => ReadTableSummaryAsync(token);

    public async Task<EditSchemaResult> GetEditSchemaAsync(
        string table,
        CancellationToken token)
    {
        JsonElement schema = await GetSchemaAsync(table, token).ConfigureAwait(false);
        return ReadEditSchema(table, schema);
    }

    private static EditSchemaResult ReadEditSchema(string table, JsonElement schema)
    {
        if (!string.Equals(RequiredString(schema, "tableId"), table, StringComparison.Ordinal))
        {
            throw new InvalidOperationException("The schema no longer matches the selected table.");
        }
        string schemaRevision = RequiredString(schema, "schemaRevision");
        var columns = ReadColumns(schema);
        string primaryKey = FindPrimaryKey(schema);
        var edits = columns.Select(column =>
        {
            bool hasField = TryFindField(schema, column.FieldId!, out JsonElement field);
            var editor = hasField
                ? BuildProductEditor(field, column.DataType)
                : new Dictionary<string, object?> { ["kind"] = EditorKind(column.DataType) };
            var constraints = hasField
                && field.TryGetProperty("constraints", out var constraintsElement)
                ? new[] { (IReadOnlyDictionary<string, object?>)ToDictionary(constraintsElement) }
                : Array.Empty<IReadOnlyDictionary<string, object?>>();
            bool hasDefault = hasField
                && field.TryGetProperty("value", out JsonElement valueSpec)
                && valueSpec.ValueKind == JsonValueKind.Object
                && valueSpec.TryGetProperty("default", out JsonElement defaultSpec)
                && defaultSpec.ValueKind == JsonValueKind.Object
                && defaultSpec.TryGetProperty("enabled", out JsonElement enabled)
                && enabled.ValueKind == JsonValueKind.True
                && defaultSpec.TryGetProperty("value", out JsonElement defaultValue)
                && defaultValue.ValueKind is not (JsonValueKind.Null or JsonValueKind.Undefined);
            return new ColumnEditSchema(
                column.Name,
                column.Name,
                hasField && RequiredString(field, "logicalType") == "autoNumber"
                    ? "autoNumber"
                    : column.DataType,
                column.Editable,
                column.Nullable,
                string.Equals(column.Name, primaryKey, StringComparison.Ordinal),
                editor,
                constraints,
                hasDefault);
        }).ToArray();
        return new EditSchemaResult(
            table,
            schemaRevision,
            "pocketbase-record-id",
            true,
            edits.Any(column => column.Editable),
            edits);
    }

    public async Task<UpdateCellResult> UpdateCellAsync(
        string table,
        object rowKey,
        string column,
        object? oldValue,
        object? newValue,
        string schemaRevision,
        CancellationToken token,
        string? expectedDigest = null)
    {
        string stage = "preflight";
        bool submitted = false;
        try
        {
            string recordId = MutationRowId(rowKey);
            IReadOnlyList<IReadOnlyDictionary<string, object?>> before =
                await ReadRowsInternalAsync(table, new[] { recordId }, schemaRevision, token, mutationPreflight: true)
                    .ConfigureAwait(false);
            stage = "guard";
            if (before.Count != 1
                || !before[0].TryGetValue(column, out object? actual)
                || !JsonEquivalent(actual, oldValue))
            {
                throw new TableEditConflictException(
                    "The row changed before the edit could be applied.");
            }
            string digestGuard = expectedDigest ?? RequiredRowDigest(before[0]);

            stage = "apply";
            JsonElement receipt = await ApplyAsync(
                table,
                schemaRevision,
                new object[]
                {
                    new Dictionary<string, object?>
                    {
                        ["kind"] = "update",
                        ["recordId"] = recordId,
                        ["values"] = new Dictionary<string, object?> { [column] = newValue },
                        ["expectedDigest"] = digestGuard,
                    },
                },
                token, () => submitted = true).ConfigureAwait(false);
            stage = "readback";
            var rows = await AwaitWriteOutcomeAsync(() => ReadRowsInternalAsync(
                table,
                new[] { recordId },
                schemaRevision,
                token)).ConfigureAwait(false);
            if (rows.Count != 1)
            {
                throw new InvalidOperationException("PocketBase omitted the updated row.");
            }
            rows[0].TryGetValue(column, out object? storedValue);
            stage = "receipt";
            RequireCommittedReadback(receipt, recordId, "update", rows[0]);
            return new UpdateCellResult(
                rowKey,
                column,
                storedValue,
                rows[0],
                Revision(schemaRevision, receipt));
        }
        catch (Exception exception)
        {
            try
            {
                Exception diagnosticException = exception is TableMutationRejectedException
                    ? exception.InnerException! : exception;
                string code = diagnosticException.GetType().Name;
                if (diagnosticException is RpcRemoteException remote)
                {
                    code = "RPC:" + remote.Code.ToString(CultureInfo.InvariantCulture);
                    // Only known product codes may cross the persisted diagnostic boundary.
                    if (remote.ErrorData is JsonElement { ValueKind: JsonValueKind.Object } data
                        && data.TryGetProperty("code", out JsonElement codeValue)
                        && codeValue.ValueKind == JsonValueKind.String
                        && codeValue.GetString() is string productCode
                        && productCode is "mutation.digest_conflict" or "mutation.revision_conflict"
                            or "mutation.schema_revision_conflict" or "mutation.record.not_found"
                            or "mutation.request.invalid" or "mutation.internal.failed"
                            or "mutation.storage.failed" or "mutation.field.read_only"
                            or "mutation.idempotency_conflict"
                            or "mutation.body.limit" or "mutation.table.not_found"
                            or "mutation.table.read_only" or "mutation.field.unknown"
                            or "mutation.field.invalid_value" or "mutation.attachment.requires_operation"
                            or "mutation.archive.requires_operation" or "mutation.metadata.invalid_data_revision"
                            or "mutation.metadata.data_revision_exhausted" or "mutation.schema.field_missing"
                            or "mutation.schema.storage_mismatch" or "mutation.schema_revision.invalid"
                            or "mutation.system.autodate_invalid" or "mutation.validation.failed"
                            or "mutation.formula.failed" or "mutation.formula.invalid_output"
                            or "mutation.computed.version_failed" or "mutation.relation.target_table_not_found"
                            or "mutation.relation.target_not_found" or "mutation.relation.pair_invalid"
                            or "mutation.relation.reciprocal_cardinality" or "mutation.relation.stored_value_invalid"
                            or "mutation.schema.autodate_invalid" or "mutation.relation.storage_failed"
                            or "mutation.lookup.schema_invalid" or "mutation.lookup.invalid_value"
                            or "mutation.lookup.storage_failed" or "lookup.value.too_expensive"
                            or "lookup.value.source_missing" or "lookup.aggregation.value_not_finite"
                            or "lookup.aggregation.value_not_numeric" or "field.migration.write_locked"
                            or "formula.dependency" or "formula.resource_limit"
                            or "formula.runtime" or "formula.type"
                            or "formula.cycle" or "formula.divide_by_zero"
                            or "formula.null" or "formula.overflow"
                            or "formula.timezone" or "formula.syntax"
                            or "schema.table.not_found" or "field.internal.failed"
                            or "field.not_found" or "field.contract.invalid"
                            or "field.capability.unsupported" or "lookup.path.invalid"
                            or "lookup.path.depth_limit" or "lookup.condition.invalid"
                            or "lookup.aggregation.invalid" or "query.request.invalid"
                            or "query.internal.failed" or "query.rows.limit"
                            or "query.storage.failed" or "query.schema.failed"
                            or "query.port.unconfigured" or "query.snapshot.failed"
                            or "query.schema.invalid" or "query.schema.unconfigured"
                            or "query.schema.unsupported_field" or "query.table.not_found"
                            or "query.computed.version_unavailable" or "query.archive.invalid"
                            or "query.table.invalid")
                    {
                        code += ":" + productCode;
                    }
                }
                Trace.TraceError(DiagnosticEvent.Failure(
                    "VibeTable.Desktop.PocketBaseTableGateway",
                    "table.updateCell." + stage,
                    code));
            }
            catch
            {
                // Diagnostics must never replace the original edit failure.
            }
            if (!submitted && exception is not TableMutationPreflightException and not TableEditConflictException)
                throw new TableMutationPreflightException(exception);
            throw;
        }
    }

    public async Task<InsertRowResult> InsertRowAsync(
        string table,
        IReadOnlyDictionary<string, object?> values,
        string schemaRevision,
        CancellationToken token)
    {
        bool submitted = false;
        try
        {
            JsonElement schema = await GetSchemaAsync(table, token).ConfigureAwait(false);
            if (!string.Equals(
                RequiredString(schema, "schemaRevision"),
                schemaRevision,
                StringComparison.Ordinal))
            {
                throw new TableMutationPreflightException(MutationErrorKind.SchemaMismatch, "The table schema changed.");
            }
            string recordId = values.TryGetValue("id", out object? requestedId)
                ? RowId(requestedId!)
                : Guid.NewGuid().ToString("N", CultureInfo.InvariantCulture)[..15];
            if (!IsPocketBaseRecordId(recordId))
            {
                throw new TableMutationPreflightException(MutationErrorKind.Validation, "The requested record id is invalid.");
            }
            var writable = schema.GetProperty("fields")
                .EnumerateArray()
                .Where(field => !FieldReadOnly(schema, field))
                .Select(field => FieldIdentityString(field, "physicalName"))
                .ToHashSet(StringComparer.Ordinal);
            var sanitizedValues = new Dictionary<string, object?>(StringComparer.Ordinal);
            foreach ((string name, object? value) in values)
            {
                if (name is "id" or "rowKey" or "__vibetableDigest" or "__vibetableRelationLabels")
                {
                    continue;
                }
                if (!writable.Contains(name))
                {
                    throw new TableMutationPreflightException(MutationErrorKind.Validation,
                        $"Insert contains unknown or read-only field '{name}'.");
                }
                sanitizedValues[name] = value;
            }
            JsonElement receipt = await ApplyAsync(
                table,
                schemaRevision,
                new object[]
                {
                    new Dictionary<string, object?>
                    {
                        ["kind"] = "insert",
                        ["recordId"] = recordId,
                        ["values"] = sanitizedValues,
                    },
                },
                token, () => submitted = true).ConfigureAwait(false);
            var rows = await AwaitWriteOutcomeAsync(() => ReadRowsInternalAsync(
                table,
                new[] { recordId },
                schemaRevision,
                token)).ConfigureAwait(false);
            if (rows.Count != 1)
            {
                throw new InvalidOperationException("PocketBase omitted the inserted row.");
            }
            RequireCommittedReadback(receipt, recordId, "insert", rows[0]);
            return new InsertRowResult(
                recordId,
                rows[0],
                Revision(schemaRevision, receipt));
        }
        catch (Exception exception) when (!submitted && exception is not TableMutationPreflightException)
        {
            throw new TableMutationPreflightException(exception);
        }
    }

    public async Task<DeleteRowsResult> DeleteRowsAsync(
        string table,
        IReadOnlyList<(object RowKey, string ExpectedDigest)> rows,
        string schemaRevision,
        CancellationToken token)
    {
        bool submitted = false;
        try
        {
            JsonElement schema = await GetSchemaAsync(table, token).ConfigureAwait(false);
            if (!string.Equals(
                RequiredString(schema, "schemaRevision"),
                schemaRevision,
                StringComparison.Ordinal))
            {
                throw new TableMutationPreflightException(MutationErrorKind.SchemaMismatch, "The table schema changed.");
            }
            string operationKind = ArchiveOperationKind(schema);
            object[] operations = rows.Select(row =>
            {
                if (!IsProductDigest(row.ExpectedDigest))
                {
                    throw new TableMutationPreflightException(MutationErrorKind.Validation,
                        "Delete requires the authoritative row digest.");
                }
                return (object)new Dictionary<string, object?>
                {
                    ["kind"] = operationKind,
                    ["recordId"] = MutationRowId(row.RowKey),
                    ["expectedDigest"] = row.ExpectedDigest,
                };
            }).ToArray();
            JsonElement receipt = await ApplyAsync(
                table,
                schemaRevision,
                operations,
                token, () => submitted = true).ConfigureAwait(false);
            return new DeleteRowsResult(
                rows.Select(row => row.RowKey).ToArray(),
                Revision(schemaRevision, receipt));
        }
        catch (Exception exception) when (!submitted && exception is not TableMutationPreflightException)
        {
            throw new TableMutationPreflightException(exception);
        }
    }

    public async Task<ReadRowsResult> ReadRowsAsync(
        string table,
        IReadOnlyList<object> rowKeys,
        CancellationToken token)
    {
        JsonElement schema = await GetSchemaAsync(table, token).ConfigureAwait(false);
        string schemaRevision = RequiredString(schema, "schemaRevision");
        var rows = await ReadRowsInternalAsync(
            table,
            rowKeys.Select(RowId).ToArray(),
            schemaRevision,
            token).ConfigureAwait(false);
        return new ReadRowsResult(rows, new MutationRevision(
            "pocketbase",
            schemaRevision,
            0));
    }

    public Task<HistoryPage> ReadChangeSetsAsync(
        ReadChangeSetsParams parameters,
        CancellationToken token)
        => _product.ReadHistoryAsync(parameters, token);

    public Task<RestorePreview> PreviewRestoreAsync(
        PreviewRestoreParams parameters,
        CancellationToken token)
        => _product.PreviewHistoryRestoreAsync(parameters, token);

    public Task<RestoreResult> ApplyRestoreAsync(
        ApplyRestoreParams parameters,
        CancellationToken token)
        => _product.ApplyHistoryRestoreAsync(parameters, token);

    public Task<TablePage> QueryTableViewRawAsync(
        string table,
        JsonElement query,
        CancellationToken token)
        => QueryTableRawViewAsync(table, query, token);

    public async Task<TablePage> OpenTableCursorRawAsync(
        string table,
        JsonElement query,
        CancellationToken token)
        => (await OpenTableSelectionAsync(table, query, token).ConfigureAwait(false)).Page;

    public async Task<TableSelectionProjection> OpenTableSelectionAsync(
        string table,
        JsonElement query,
        CancellationToken token)
    {
        JsonElement request = JsonSerializer.SerializeToElement(
            new Dictionary<string, object?>
            {
                ["tableId"] = table,
                ["query"] = OpaqueCursorQueryBody(query),
            },
            JsonOptions);
        JsonElement response = await _product.OpenSelectionProjectionAsync(request, token)
            .ConfigureAwait(false);
        JsonElement schema = RequiredProperty(response, "schemaSnapshot");
        JsonElement cursorWindow = RequiredProperty(response, "cursorWindow");
        TablePage page = ReadCursorWindow(table, schema, cursorWindow);
        string schemaRevision = RequiredString(schema, "schemaRevision");
        int dataRevision = RequiredInt(schema, "dataRevision");
        if (!string.Equals(page.QuerySnapshot!.SchemaRevision, schemaRevision, StringComparison.Ordinal)
            || page.QuerySnapshot.DataRevision != dataRevision)
        {
            throw new InvalidOperationException(
                "The selection projection contains mismatched revisions.");
        }
        JsonElement frozenSchema = schema.Clone();
        _ = CacheSchema(table, frozenSchema);
        return new TableSelectionProjection(
            page,
            ReadEditSchema(table, frozenSchema));
    }

    private JsonElement CacheSchema(string table, JsonElement schema)
    {
        JsonElement candidate = schema.Clone();
        return _schemas.AddOrUpdate(
            table,
            candidate,
            (_, current) => ShouldReplaceCachedSchema(current, candidate)
                ? candidate
                : current);
    }

    private static bool ShouldReplaceCachedSchema(
        JsonElement current,
        JsonElement candidate)
    {
        int currentDataRevision = RequiredInt(current, "dataRevision");
        int candidateDataRevision = RequiredInt(candidate, "dataRevision");
        if (candidateDataRevision != currentDataRevision)
        {
            return candidateDataRevision > currentDataRevision;
        }
        string currentSchemaRevision = RequiredString(current, "schemaRevision");
        string candidateSchemaRevision = RequiredString(candidate, "schemaRevision");
        if (string.Equals(
            currentSchemaRevision,
            candidateSchemaRevision,
            StringComparison.Ordinal))
        {
            return true;
        }
        return TryRevisionNumber(SchemaRevisionPattern, candidateSchemaRevision, out int candidateValue)
            && TryRevisionNumber(SchemaRevisionPattern, currentSchemaRevision, out int currentValue)
            && candidateValue > currentValue;
    }

    private static bool TryRevisionNumber(Regex pattern, string value, out int revision)
    {
        revision = 0;
        Match match = pattern.Match(value);
        return match.Success
            && int.TryParse(
                match.Groups[1].Value,
                NumberStyles.None,
                CultureInfo.InvariantCulture,
                out revision);
    }

    public async Task<TablePage> FetchTableCursorAsync(
        string cursor,
        CancellationToken token)
    {
        JsonElement response = await _product.FetchQueryCursorAsync(
            JsonSerializer.SerializeToElement(
                new Dictionary<string, object?> { ["cursor"] = cursor }, JsonOptions),
            token).ConfigureAwait(false);
        QuerySnapshot snapshot = ReadQuerySnapshot(
            RequiredProperty(response, "querySnapshot"));
        JsonElement schema = await GetSchemaAsync(snapshot.Table, token).ConfigureAwait(false);
        return ReadCursorWindow(snapshot.Table, schema, response);
    }

    private async Task<TablePage> QueryTableRawViewAsync(
        string table,
        JsonElement query,
        CancellationToken token)
    {
        if (query.ValueKind != JsonValueKind.Object)
        {
            throw new ArgumentException("Canonical ViewQuery must be an object.", nameof(query));
        }
        JsonElement schema = await GetSchemaAsync(table, token, refresh: true).ConfigureAwait(false);
        JsonElement request = JsonSerializer.SerializeToElement(
            new Dictionary<string, object?>
            {
                ["tableId"] = table,
                ["view"] = OpaqueViewBody(query),
            },
            JsonOptions);
        JsonElement response = await _product.QueryViewAsync(request, token).ConfigureAwait(false);
        return ReadViewPage(table, schema, response);
    }

    private static Dictionary<string, object?> OpaqueViewBody(JsonElement flatQuery)
    {
        var query = new Dictionary<string, object?>(StringComparer.Ordinal);
        var view = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["groups"] = Array.Empty<object>(),
            ["summaries"] = Array.Empty<object>(),
            ["groupOffset"] = 0,
            ["groupLimit"] = 100,
        };
        foreach (JsonProperty property in flatQuery.EnumerateObject())
        {
            switch (property.Name)
            {
                case "groups":
                case "summaries":
                case "groupOffset":
                case "groupLimit":
                    view[property.Name] = property.Value.Clone();
                    break;
                default:
                    query[property.Name] = property.Value.Clone();
                    break;
            }
        }
        view["query"] = query;
        return view;
    }

    private static Dictionary<string, object?> OpaqueCursorQueryBody(JsonElement flatQuery)
    {
        var query = new Dictionary<string, object?>(StringComparer.Ordinal);
        foreach (JsonProperty property in flatQuery.EnumerateObject())
        {
            if (property.Name is "groups" or "summaries" or "groupOffset" or "groupLimit")
            {
                continue;
            }
            query[property.Name] = property.Value.Clone();
        }
        return query;
    }

    private static TablePage ReadCursorWindow(
        string table,
        JsonElement schema,
        JsonElement response)
    {
        QuerySnapshot snapshot = ReadQuerySnapshot(
            RequiredProperty(response, "querySnapshot"));
        string schemaRevision = RequiredString(schema, "schemaRevision");
        if (snapshot.Table != table || snapshot.SchemaRevision != schemaRevision)
        {
            throw new InvalidOperationException("The cursor no longer matches the table schema.");
        }
        IReadOnlyList<Dictionary<string, object?>> rows = ReadRows(
            RequiredProperty(response, "rows"), FindPrimaryKey(schema));
        string? nextCursor = null;
        JsonElement next = RequiredProperty(response, "nextCursor");
        if (next.ValueKind == JsonValueKind.String)
        {
            nextCursor = next.GetString();
        }
        else if (next.ValueKind != JsonValueKind.Null)
        {
            throw new InvalidOperationException("PocketBase returned an invalid cursor token.");
        }
        bool hasMore = RequiredBoolean(response, "hasMore");
        if (hasMore != (nextCursor is not null))
        {
            throw new InvalidOperationException("PocketBase returned inconsistent cursor state.");
        }
        return new TablePage(
            table,
            ReadColumns(schema),
            rows,
            0,
            Math.Max(rows.Count, 1),
            RequiredInt(response, "totalRows"),
            "remote",
            RequiredInt(response, "filteredRows"),
            snapshot,
            new MutationRevision("pocketbase", schemaRevision, snapshot.DataRevision),
            NextCursor: nextCursor,
            HasMore: hasMore);
    }

    private TablePage ReadViewPage(string table, JsonElement schema, JsonElement response)
    {
        JsonElement page = RequiredProperty(response, "page");
        QuerySnapshot snapshot = ReadQuerySnapshot(RequiredProperty(page, "snapshot"));
        string schemaRevision = RequiredString(schema, "schemaRevision");
        if (!string.Equals(snapshot.SchemaRevision, schemaRevision, StringComparison.Ordinal))
        {
            throw new InvalidOperationException("The table schema changed while the page was loading.");
        }
        int total = RequiredInt(page, "totalRows");
        int filtered = RequiredInt(page, "filteredRows");
        return new TablePage(
            table,
            ReadColumns(schema),
            ReadRows(page.GetProperty("rows"), FindPrimaryKey(schema)),
            RequiredInt(page, "offset"),
            RequiredInt(page, "limit"),
            total,
            "remote",
            filtered,
            snapshot,
            new MutationRevision("pocketbase", schemaRevision, snapshot.DataRevision),
            ReadGroupRows(RequiredProperty(response, "groupRows")),
            RequiredInt(response, "groupOffset"),
            RequiredInt(response, "groupLimit"),
            RequiredBoolean(response, "hasMoreGroups"));
    }

    public async Task<SnapshotValidation> ValidateSnapshotAsync(
        QuerySnapshot snapshot,
        int? currentRevision,
        CancellationToken token)
    {
        JsonElement response = await _product.ValidateSnapshotAsync(
            JsonSerializer.SerializeToElement(
                new Dictionary<string, object?> { ["snapshot"] = snapshot },
                JsonOptions),
            token).ConfigureAwait(false);
        return ReadSnapshotValidation(response);
    }

    public Task<PastePlan> PreviewPasteAsync(
        string collection,
        string schemaRevision,
        IReadOnlyDictionary<string, object?> selection,
        PasteStartCell startCell,
        IReadOnlyList<IReadOnlyList<PasteCell>> cells,
        CancellationToken token)
        => _product.PreviewPasteAsync(
            new PreviewPasteRpcParams(collection, schemaRevision, selection, startCell, cells), token);

    public async Task<ApplyPasteResult> ApplyPasteAsync(
        string collection,
        string token,
        string idempotencyKey,
        CancellationToken cancellationToken)
    {
        try
        {
            return await AwaitWriteOutcomeAsync(() => _product.ApplyPasteAsync(
                new ApplyPasteRpcParams(collection, token, idempotencyKey), cancellationToken)).ConfigureAwait(false);
        }
        catch (RpcRemoteException remote) when (MutationErrorMapper.MapPasteApplyRejection(remote) is { } rejection)
        {
            throw new TableMutationRejectedException(rejection, remote);
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _product.Dispose();
    }

    private async Task<TableSummary> ReadTableSummaryAsync(CancellationToken token)
    {
        ThrowIfDisposed();
        JsonElement response = await _product.ListTablesAsync(
            JsonSerializer.SerializeToElement(new Dictionary<string, object?>(), JsonOptions),
            token).ConfigureAwait(false);
        return ParseTableSummary(response);
    }

    internal static TableSummary ParseTableSummary(JsonElement response)
    {
        if (!response.TryGetProperty("tables", out var values)
            || values.ValueKind != JsonValueKind.Array)
        {
            throw new InvalidOperationException("PocketBase returned an invalid table catalog.");
        }
        var tables = new List<string>();
        var views = new List<string>();
        var displayNames = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (JsonElement item in values.EnumerateArray())
        {
            string tableId = RequiredString(item, "tableId");
            string kind = RequiredString(item, "kind");
            (kind == "view" ? views : tables).Add(tableId);
            displayNames[tableId] = RequiredString(item, "displayName");
        }
        return new TableSummary(tables, views, displayNames);
    }

    private async Task<JsonElement> GetSchemaAsync(
        string table,
        CancellationToken token,
        bool refresh = false)
    {
        ThrowIfDisposed();
        if (!refresh && _schemas.TryGetValue(table, out JsonElement cached))
        {
            return cached;
        }
        JsonElement schema = await _product.GetTableSchemaAsync(
            JsonSerializer.SerializeToElement(
                new Dictionary<string, object?> { ["tableId"] = table },
                JsonOptions),
            token).ConfigureAwait(false);
        return CacheSchema(table, schema);
    }

    private async Task<IReadOnlyList<IReadOnlyDictionary<string, object?>>> ReadRowsInternalAsync(
        string table,
        IReadOnlyList<string> rowIds,
        string schemaRevision,
        CancellationToken token,
        bool mutationPreflight = false)
    {
        JsonElement schema = await GetSchemaAsync(table, token).ConfigureAwait(false);
        if (!string.Equals(
            RequiredString(schema, "schemaRevision"),
            schemaRevision,
            StringComparison.Ordinal))
        {
            // Only the initial Update read can prove that no Apply was submitted.
            // Insert/Update readback and ordinary reads retain their original unknown failure.
            if (mutationPreflight)
                throw new TableMutationPreflightException(MutationErrorKind.SchemaMismatch, "The table schema changed.");
            throw new InvalidOperationException("The table schema changed.");
        }
        JsonElement response = await _product.ReadRowsAsync(
            JsonSerializer.SerializeToElement(
                new Dictionary<string, object?>
                {
                    ["tableId"] = table,
                    ["rowIds"] = rowIds,
                },
                JsonOptions),
            token).ConfigureAwait(false);
        return ReadRows(response.GetProperty("rows"), FindPrimaryKey(schema))
            .Cast<IReadOnlyDictionary<string, object?>>()
            .ToArray();
    }

    private async Task<JsonElement> ApplyAsync(
        string table,
        string schemaRevision,
        IReadOnlyList<object> operations,
        CancellationToken token,
        Action onSubmitting)
    {
        string requestId = Guid.NewGuid().ToString("N", CultureInfo.InvariantCulture);
        var request = new Dictionary<string, object?>
        {
            ["contractVersion"] = "2.0",
            ["requestId"] = requestId,
            ["idempotencyKey"] = requestId,
            ["tableId"] = table,
            ["schemaRevision"] = schemaRevision,
            ["operations"] = operations,
            ["actor"] = new Dictionary<string, object?>
            {
                ["type"] = "user",
                ["id"] = "local-user",
                ["displayName"] = null,
            },
            ["expectedRevision"] = null,
            ["expectedDigest"] = null,
        };
        JsonElement payload = JsonSerializer.SerializeToElement(request, JsonOptions);
        onSubmitting();
        try
        {
            return await AwaitWriteOutcomeAsync(() => _product.ApplyMutationAsync(payload, token)).ConfigureAwait(false);
        }
        catch (RpcRemoteException remote) when (MutationErrorMapper.MapApplyRejection(remote) is { } rejection)
        {
            throw new TableMutationRejectedException(rejection, remote);
        }
    }

    private static async Task<T> AwaitWriteOutcomeAsync<T>(Func<Task<T>> operation)
    {
        try { return await operation().ConfigureAwait(false); }
        catch (Exception exception) when (exception is BackendUnavailableException
            or OperationCanceledException or TimeoutException or System.IO.IOException
            or System.Net.Http.HttpRequestException)
        {
            // A transport/cancellation result after submission cannot prove zero writes.
            throw new InvalidOperationException(
                "写入结果尚未确认，请重新打开工作区并核实数据，不要直接重试写入。", exception);
        }
    }

    private static IReadOnlyList<ColumnSchema> ReadColumns(JsonElement schema)
    {
        if (!schema.TryGetProperty("fields", out var fields)
            || fields.ValueKind != JsonValueKind.Array)
        {
            throw new InvalidOperationException("PocketBase returned an invalid field catalog.");
        }
        var result = new List<ColumnSchema>();
        string tableId = RequiredString(schema, "tableId");
        bool hasRecordId = false;
        foreach (JsonElement field in fields.EnumerateArray())
        {
            string fieldId = FieldIdentityString(field, "fieldId");
            hasRecordId |= fieldId == "id"
                || FieldIdentityString(field, "physicalName") == "id";
            string kind = FieldKind(field);
            string dataType = GridDataType(field);
            int? precision = null;
            int? scale = RequiredInt(RequiredProperty(field, "display"), "displayScale");
            var filterOptions = new List<ColumnFilterOption>();
            JsonElement constraints = RequiredProperty(field, "constraints");
            if (constraints.ValueKind != JsonValueKind.Object)
            {
                throw new InvalidOperationException(
                    "PocketBase returned invalid field constraints.");
            }
            if (field.TryGetProperty("select", out JsonElement selection)
                && selection.ValueKind == JsonValueKind.Object
                && selection.TryGetProperty("options", out JsonElement options)
                && options.ValueKind == JsonValueKind.Array)
            {
                foreach (JsonElement option in options.EnumerateArray())
                {
                    if (RequiredString(option, "state") == "active")
                    {
                        filterOptions.Add(new ColumnFilterOption(
                            RequiredString(option, "optionId"),
                            RequiredString(option, "label")));
                    }
                }
            }
            string logicalType = EffectiveLogicalType(field);
            string filterInput = kind == "relation" ? "relation" : logicalType switch
            {
                "select" => "select",
                "multiSelect" => "multiSelect",
                "date" => "date",
                "dateTime" or "autoDate" => "dateTime",
                "time" => "time",
                "bool" => "boolean",
                "number" => "number",
                _ => "text",
            };
            JsonElement capability = FindCapability(schema, logicalType);
            result.Add(new ColumnSchema(
                FieldIdentityString(field, "physicalName"),
                RequiredString(field, "displayName"),
                dataType,
                !FieldReadOnly(schema, field),
                !RequiredBoolean(RequiredProperty(field, "value"), "required"),
                scale,
                precision,
                fieldId,
                kind,
                kind == "relation" ? $"{tableId}.{fieldId}" : null,
                kind == "lookup" ? $"{tableId}.{fieldId}" : null,
                kind == "attachment"
                    ? ReadAttachmentPolicy(field)
                    : null,
                RequiredStringArray(capability, "filterOperators"),
                filterInput,
                filterOptions,
                ReadDisplaySpec(field),
                kind == "formula"
                    && field.TryGetProperty("formula", out JsonElement formula)
                    && formula.TryGetProperty("resultElementType", out JsonElement elementType)
                    ? elementType.GetString()
                    : null,
                field.TryGetProperty("select", out JsonElement selectSpec)
                    && selectSpec.ValueKind == JsonValueKind.Object
                    ? JsonSerializer.Deserialize<IReadOnlyList<FieldSelectOptionV2>>(
                        selectSpec.GetProperty("options").GetRawText(), JsonOptions)
                    : null));
        }
        if (!hasRecordId)
        {
            result.Insert(0, new ColumnSchema(
                "id",
                "ID",
                "text",
                false,
                false,
                FieldId: "id",
                Kind: "scalar",
                FilterOperators:
                ["eq", "ne", "contains", "starts_with", "ends_with", "in", "is_null", "is_not_null"]));
        }
        return result;
    }

    private static string FindPrimaryKey(JsonElement schema)
    {
        foreach (JsonElement field in schema.GetProperty("fields").EnumerateArray())
        {
            string physical = FieldIdentityString(field, "physicalName");
            if (physical == "id" || FieldIdentityString(field, "fieldId") == "id")
            {
                return physical;
            }
        }
        // PocketBase's record id is a system field and is intentionally not
        // duplicated in the normalized product definition.
        return "id";
    }

    private static bool TryFindField(
        JsonElement schema,
        string fieldId,
        out JsonElement result)
    {
        foreach (JsonElement field in schema.GetProperty("fields").EnumerateArray())
        {
            if (FieldIdentityString(field, "fieldId") == fieldId)
            {
                result = field;
                return true;
            }
        }
        result = default;
        return false;
    }

    private static string ArchiveOperationKind(JsonElement schema)
    {
        if (!schema.TryGetProperty("archivePolicy", out JsonElement policy)
            || policy.ValueKind != JsonValueKind.Object)
        {
            throw new InvalidOperationException(
                "PocketBase schema omitted 'archivePolicy'.");
        }
        return RequiredString(policy, "mode") switch
        {
            "none" => "delete",
            "status" or "deletedAt" => "archive",
            _ => throw new InvalidOperationException(
                "PocketBase returned an invalid archive policy."),
        };
    }

    private static IReadOnlyDictionary<string, object?> ReadAttachmentPolicy(
        JsonElement field)
    {
        if (!field.TryGetProperty("file", out JsonElement policy)
            || policy.ValueKind != JsonValueKind.Object)
        {
            throw new InvalidOperationException(
                "PocketBase attachment field omitted 'attachmentPolicy'.");
        }
        var result = ToDictionary(policy);
        if (result.Remove("thumbs", out object? thumbs))
        {
            result["thumbnailVariants"] = thumbs;
        }
        return result;
    }

    private static List<Dictionary<string, object?>> ReadRows(
        JsonElement rows,
        string primaryKey)
    {
        if (rows.ValueKind != JsonValueKind.Array)
        {
            throw new InvalidOperationException("PocketBase returned invalid rows.");
        }
        var result = new List<Dictionary<string, object?>>();
        foreach (JsonElement row in rows.EnumerateArray())
        {
            var converted = ToDictionary(row);
            if (!converted.TryGetValue(primaryKey, out object? rowKey) || rowKey is null)
            {
                throw new InvalidOperationException("PocketBase row omitted the stable record id.");
            }
            converted["rowKey"] = rowKey;
            result.Add(converted);
        }
        return result;
    }

    private static IReadOnlyList<GroupRow> ReadGroupRows(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.Array)
        {
            throw new InvalidOperationException("PocketBase returned invalid group rows.");
        }
        var result = new List<GroupRow>();
        foreach (JsonElement row in value.EnumerateArray())
        {
            JsonElement key = RequiredProperty(row, "key");
            JsonElement summaries = RequiredProperty(row, "summaries");
            if (key.ValueKind != JsonValueKind.Array || summaries.ValueKind != JsonValueKind.Array)
            {
                throw new InvalidOperationException("PocketBase returned invalid group rows.");
            }
            result.Add(new GroupRow(
                key.EnumerateArray().Select(ToObject).ToArray(),
                RequiredLong(row, "count"),
                summaries.EnumerateArray().Select(ToObject).ToArray(),
                row.TryGetProperty("parentCount", out JsonElement parentCount)
                    ? RequiredLong(row, "parentCount")
                    : null,
                row.TryGetProperty("parentSummaries", out JsonElement parentSummaries)
                    && parentSummaries.ValueKind == JsonValueKind.Array
                    ? parentSummaries.EnumerateArray().Select(ToObject).ToArray()
                    : null));
        }
        return result;
    }

    private static MutationRevision Revision(string schemaRevision, JsonElement receipt)
    {
        string value = RequiredString(receipt, "newRevision");
        Match match = RevisionPattern.Match(value);
        if (!match.Success
            || !int.TryParse(
                match.Groups[1].Value,
                NumberStyles.None,
                CultureInfo.InvariantCulture,
                out int dataRevision))
        {
            throw new InvalidOperationException(
                "PocketBase returned an invalid data revision.");
        }
        return new MutationRevision("pocketbase", schemaRevision, dataRevision);
    }

    private static string EffectiveLogicalType(JsonElement field)
    {
        string logicalType = RequiredString(field, "logicalType");
        if (logicalType == "formula")
        {
            return RequiredString(RequiredProperty(field, "formula"), "resultType");
        }
        if (logicalType == "lookup"
            && RequiredProperty(field, "lookup").TryGetProperty("aggregation", out JsonElement aggregation)
            && aggregation.ValueKind == JsonValueKind.String
            && aggregation.GetString() is "countRecords" or "countNonEmpty" or "countDistinct"
                or "sum" or "average" or "min" or "max")
        {
            // Schema v2 numeric aggregations publish scalar numbers, not value lists.
            return "number";
        }
        return logicalType;
    }

    private static string GridDataType(JsonElement field)
    {
        string value = EffectiveLogicalType(field);
        if (value == "number" && RequiredString(field, "logicalType") != "lookup")
        {
            JsonElement options = RequiredProperty(RequiredProperty(field, "storage"), "options");
            value = RequiredBoolean(options, "onlyInt") ? "integer" : "number";
        }
        else if (value == "lookup")
        {
            value = "json";
        }
        return value switch
        {
            "text" or "editor" or "email" or "url" or "select"
                or "multiSelect" or "autoNumber" => "text",
            "integer" => "integer",
            "number" => "decimal",
            "bool" => "boolean",
            "date" => "date",
            "dateTime" or "autoDate" or "autodate" => "datetime",
            "time" => "time",
            "json" or "geoPoint" => "json",
            "file" or "relation" => "text",
            _ => throw new InvalidOperationException(
                $"PocketBase returned unknown data type '{value}'."),
        };
    }

    private static string EditorKind(string dataType) => dataType switch
    {
        "integer" or "decimal" => "number",
        "boolean" => "boolean",
        "date" or "datetime" or "time" => "date",
        "json" => "json",
        _ => "text",
    };

    private static Dictionary<string, object?> BuildProductEditor(
        JsonElement field,
        string rendererDataType)
    {
        string productDataType = RequiredString(field, "logicalType");
        var editor = new Dictionary<string, object?>(StringComparer.Ordinal);
        switch (productDataType)
        {
            case "multiSelect":
                editor["kind"] = "multi_select";
                editor["options"] = ReadEnumOptions(field);
                editor["allowCustom"] = false;
                break;
            case "select":
                editor["kind"] = "single_select";
                editor["options"] = ReadEnumOptions(field);
                editor["allowCustom"] = false;
                break;
            case "json":
            case "geoPoint":
                editor["kind"] = "json";
                editor["schema"] = ReadJsonSchema(field);
                break;
            case "number":
                editor["kind"] = "number";
                JsonElement options = RequiredProperty(RequiredProperty(field, "storage"), "options");
                editor["storage"] = RequiredBoolean(options, "onlyInt") ? "integer" : "decimal";
                AddNumericEditorLimits(editor, field);
                break;
            case "bool":
                editor["kind"] = "boolean";
                break;
            case "date":
            case "dateTime":
            case "time":
            case "autoDate":
                editor["kind"] = "date";
                editor["dateType"] = productDataType switch
                {
                    "date" => "date",
                    "time" => "time",
                    _ => "datetime",
                };
                break;
            case "formula":
            case "lookup":
                AddRendererEditor(editor, rendererDataType);
                break;
            default:
                editor["kind"] = EditorKind(rendererDataType);
                editor["multiline"] = productDataType == "editor";
                break;
        }
        return editor;
    }

    private static void AddRendererEditor(
        IDictionary<string, object?> editor,
        string rendererDataType)
    {
        string kind = EditorKind(rendererDataType);
        editor["kind"] = kind;
        if (kind == "number")
        {
            editor["storage"] = rendererDataType == "integer"
                ? "integer"
                : "decimal";
        }
        else if (kind == "date")
        {
            editor["dateType"] = rendererDataType;
        }
    }

    private static object?[] ReadEnumOptions(JsonElement field)
    {
        if (!field.TryGetProperty("select", out JsonElement selection)
            || !selection.TryGetProperty("options", out JsonElement options)
            || options.ValueKind != JsonValueKind.Array)
        {
            return Array.Empty<object?>();
        }
        return options.EnumerateArray()
            .Where(option => RequiredString(option, "state") == "active")
            .Select(option => ToObject(option.GetProperty("optionId")))
            .ToArray();
    }

    private static object? ReadJsonSchema(JsonElement field)
    {
        if (field.TryGetProperty("json", out JsonElement json)
            && json.ValueKind == JsonValueKind.Object
            && json.TryGetProperty("schema", out JsonElement schema))
        {
            return ToObject(schema);
        }
        return null;
    }

    private static void AddNumericEditorLimits(
        IDictionary<string, object?> editor,
        JsonElement field)
    {
        // Display-only settings (displayScale, precision) must never constrain
        // input: a column shown with 2 decimals still accepts 1.234567. Real
        // storage constraints come from storage.onlyInt and constraints.range
        // only, so the editor carries no scale/precision here.
        JsonElement range = RequiredProperty(RequiredProperty(field, "constraints"), "range");
        JsonElement minimum = RequiredProperty(range, "min");
        JsonElement maximum = RequiredProperty(range, "max");
        if (minimum.ValueKind != JsonValueKind.Null)
        {
            editor["minValue"] = ToObject(minimum);
        }
        if (maximum.ValueKind != JsonValueKind.Null)
        {
            editor["maxValue"] = ToObject(maximum);
        }
    }

    private static FieldDisplayV2? ReadDisplaySpec(JsonElement field)
    {
        return field.TryGetProperty("display", out JsonElement display)
            && display.ValueKind == JsonValueKind.Object
            ? JsonSerializer.Deserialize<FieldDisplayV2>(display, JsonOptions)
            : null;
    }

    private static string FieldIdentityString(JsonElement field, string name)
        => RequiredString(RequiredProperty(field, "identity"), name);

    private static string FieldKind(JsonElement field)
        => RequiredString(field, "logicalType") switch
        {
            "autoDate" => "system",
            "relation" => "relation",
            "file" => "attachment",
            "formula" => "formula",
            "lookup" => "lookup",
            _ => "scalar",
        };

    private static bool FieldReadOnly(JsonElement schema, JsonElement field)
    {
        string logicalType = RequiredString(field, "logicalType");
        JsonElement lifecycle = RequiredProperty(field, "lifecycle");
        return RequiredString(schema, "kind") == "view"
            || logicalType is "autoDate" or "autoNumber" or "formula" or "lookup"
            || RequiredString(lifecycle, "state") != "active";
    }

    private static JsonElement FindCapability(JsonElement schema, string logicalType)
    {
        JsonElement capabilities = RequiredProperty(schema, "capabilities");
        if (capabilities.ValueKind != JsonValueKind.Array)
        {
            throw new InvalidOperationException("PocketBase returned invalid capabilities.");
        }
        foreach (JsonElement capability in capabilities.EnumerateArray())
        {
            if (RequiredString(capability, "logicalType") == logicalType)
            {
                return capability;
            }
        }
        throw new InvalidOperationException(
            $"PocketBase omitted capability for '{logicalType}'.");
    }

    private static string MutationRowId(object value)
    {
        string id = RowId(value);
        if (string.IsNullOrEmpty(id))
            throw new TableMutationPreflightException(MutationErrorKind.Validation, "The row id must be non-empty.");
        return id;
    }

    private static string RowId(object value)
        => Convert.ToString(value, CultureInfo.InvariantCulture)
            ?? throw new ArgumentException("Row id cannot be null.", nameof(value));

    private static string RequiredString(JsonElement value, string name)
    {
        if (!value.TryGetProperty(name, out JsonElement property)
            || property.ValueKind != JsonValueKind.String
            || string.IsNullOrWhiteSpace(property.GetString()))
        {
            throw new InvalidOperationException($"PocketBase response omitted '{name}'.");
        }
        return property.GetString()!;
    }

    private static int RequiredInt(JsonElement value, string name)
    {
        if (!value.TryGetProperty(name, out JsonElement property)
            || !property.TryGetInt32(out int result))
        {
            throw new InvalidOperationException($"PocketBase response omitted '{name}'.");
        }
        return result;
    }

    private static JsonElement RequiredProperty(JsonElement value, string name)
    {
        if (value.ValueKind != JsonValueKind.Object
            || !value.TryGetProperty(name, out JsonElement property))
        {
            throw new InvalidOperationException(
                $"PocketBase response omitted '{name}'.");
        }
        return property;
    }

    private static long RequiredLong(JsonElement value, string name)
    {
        if (value.ValueKind != JsonValueKind.Object
            || !value.TryGetProperty(name, out JsonElement property)
            || !property.TryGetInt64(out long result))
        {
            throw new InvalidOperationException($"PocketBase response omitted '{name}'.");
        }
        return result;
    }

    private static bool RequiredBoolean(JsonElement value, string name)
    {
        if (!value.TryGetProperty(name, out JsonElement property)
            || property.ValueKind is not (
                JsonValueKind.True or JsonValueKind.False))
        {
            throw new InvalidOperationException(
                $"PocketBase response omitted '{name}'.");
        }
        return property.GetBoolean();
    }

    private static int? OptionalInt(JsonElement value, string name)
        => value.TryGetProperty(name, out JsonElement property)
            && property.TryGetInt32(out int result)
                ? result
                : null;

    private static QuerySnapshot ReadQuerySnapshot(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.Object)
        {
            throw new InvalidOperationException(
                "PocketBase returned an invalid query snapshot.");
        }
        string snapshotId = RequiredString(value, "snapshotId");
        string digest = RequiredString(value, "digest");
        string databaseId = RequiredString(value, "databaseId");
        string table = RequiredString(value, "table");
        string schemaRevision = RequiredString(value, "schemaRevision");
        int dataRevision = RequiredInt(value, "dataRevision");
        JsonElement query = RequiredProperty(value, "normalizedQuery");
        if (snapshotId.Length != 32
            || snapshotId.Any(character => !Uri.IsHexDigit(character))
            || digest.Length != 64
            || digest.Any(character => !Uri.IsHexDigit(character))
            || dataRevision < 0
            || query.ValueKind != JsonValueKind.Object
            || RequiredInt(query, "offset") < 0
            || RequiredInt(query, "limit") < 1)
        {
            throw new InvalidOperationException(
                "PocketBase returned an invalid query snapshot.");
        }
        return new QuerySnapshot(
            snapshotId,
            digest,
            databaseId,
            table,
            schemaRevision,
            dataRevision,
            query.EnumerateObject().ToDictionary(
                property => property.Name,
                // Snapshot validation must receive the original numeric predicates.
                property => property.Name == "filters" ? property.Value.Clone() : ToObject(property.Value),
                StringComparer.Ordinal),
            ReadOptionalClockPeriod(value));
    }

    /// <summary>
    /// Volatile (formula-clock) views carry a readable <c>clockPeriod</c> that
    /// fixes every row of the page to one instant. Ordinary snapshots omit the
    /// key; absent/null/empty values stay <c>null</c> so the closed wire form
    /// never regresses for older snapshots.
    /// </summary>
    private static string? ReadOptionalClockPeriod(JsonElement value)
    {
        if (!value.TryGetProperty("clockPeriod", out JsonElement clock))
        {
            return null;
        }
        if (clock.ValueKind == JsonValueKind.Null)
        {
            return null;
        }
        if (clock.ValueKind != JsonValueKind.String)
        {
            throw new InvalidOperationException(
                "PocketBase returned an invalid query snapshot.");
        }
        string? period = clock.GetString();
        return string.IsNullOrEmpty(period) ? null : period;
    }

    private static SnapshotValidation ReadSnapshotValidation(JsonElement value)
    {
        bool valid = RequiredBoolean(value, "valid");
        int currentDataRevision = RequiredInt(value, "currentDataRevision");
        string currentSchemaRevision =
            RequiredString(value, "currentSchemaRevision");
        string? reason = null;
        if (value.TryGetProperty("reason", out JsonElement reasonValue))
        {
            if (reasonValue.ValueKind == JsonValueKind.String)
            {
                reason = reasonValue.GetString();
            }
            else if (reasonValue.ValueKind != JsonValueKind.Null)
            {
                throw new InvalidOperationException(
                    "PocketBase returned invalid snapshot validation.");
            }
        }
        if (currentDataRevision < 0
            || (valid && !string.IsNullOrEmpty(reason))
            || (!valid && reason is not (
                "query_changed" or "schema_changed" or "application_write")))
        {
            throw new InvalidOperationException(
                "PocketBase returned invalid snapshot validation.");
        }
        return new SnapshotValidation(
            valid,
            reason,
            currentDataRevision,
            currentSchemaRevision);
    }

    private static Dictionary<string, object?> ToDictionary(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.Object)
        {
            throw new InvalidOperationException("PocketBase response expected an object.");
        }
        return value.EnumerateObject().ToDictionary(
            property => property.Name,
            property => ToObject(property.Value),
            StringComparer.Ordinal);
    }

    private static IReadOnlyList<IReadOnlyDictionary<string, object?>> ToDictionaryList(
        JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.Array)
        {
            return Array.Empty<IReadOnlyDictionary<string, object?>>();
        }
        return value.EnumerateArray()
            .Select(item => (IReadOnlyDictionary<string, object?>)ToDictionary(item))
            .ToArray();
    }

    private static IReadOnlyList<string> RequiredStringArray(
        JsonElement value,
        string propertyName)
    {
        JsonElement property = RequiredProperty(value, propertyName);
        if (property.ValueKind != JsonValueKind.Array)
        {
            throw new InvalidOperationException(
                $"PocketBase returned invalid {propertyName}.");
        }
        var result = new List<string>();
        foreach (JsonElement item in property.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String
                || string.IsNullOrWhiteSpace(item.GetString()))
            {
                throw new InvalidOperationException(
                    $"PocketBase returned invalid {propertyName}.");
            }
            result.Add(item.GetString()!);
        }
        return result;
    }

    private static object? ToObject(JsonElement value) => value.ValueKind switch
    {
        JsonValueKind.Null or JsonValueKind.Undefined => null,
        JsonValueKind.String => value.GetString(),
        JsonValueKind.True => true,
        JsonValueKind.False => false,
        JsonValueKind.Number when value.TryGetInt64(out long integer) => integer,
        JsonValueKind.Number => value.GetDouble(),
        JsonValueKind.Object => ToDictionary(value),
        JsonValueKind.Array => value.EnumerateArray().Select(ToObject).ToArray(),
        _ => value.Clone(),
    };

    private static bool JsonEquivalent(object? left, object? right)
        => JsonEquivalent(
            JsonSerializer.SerializeToElement(left, JsonOptions),
            JsonSerializer.SerializeToElement(right, JsonOptions));

    private static bool JsonEquivalent(JsonElement left, JsonElement right)
    {
        if (left.ValueKind != right.ValueKind)
        {
            return false;
        }
        return left.ValueKind switch
        {
            JsonValueKind.Object => JsonObjectsEquivalent(left, right),
            JsonValueKind.Array => left.GetArrayLength() == right.GetArrayLength()
                && left.EnumerateArray()
                    .Zip(right.EnumerateArray(), JsonEquivalent)
                    .All(equivalent => equivalent),
            JsonValueKind.String => string.Equals(
                left.GetString(),
                right.GetString(),
                StringComparison.Ordinal),
            JsonValueKind.Number => JsonNumbersEquivalent(left, right),
            JsonValueKind.True or JsonValueKind.False => left.GetBoolean() == right.GetBoolean(),
            JsonValueKind.Null or JsonValueKind.Undefined => true,
            _ => false,
        };
    }

    private static bool JsonObjectsEquivalent(JsonElement left, JsonElement right)
    {
        var leftProperties = left.EnumerateObject().ToArray();
        var rightProperties = right.EnumerateObject().ToArray();
        if (leftProperties.Length != rightProperties.Length)
        {
            return false;
        }
        return leftProperties.All(property =>
            right.TryGetProperty(property.Name, out JsonElement rightValue)
            && JsonEquivalent(property.Value, rightValue));
    }

    private static bool JsonNumbersEquivalent(JsonElement left, JsonElement right)
    {
        if (left.TryGetDecimal(out decimal leftDecimal)
            && right.TryGetDecimal(out decimal rightDecimal))
        {
            return leftDecimal == rightDecimal;
        }
        return left.GetDouble().Equals(right.GetDouble());
    }

    private static bool IsProductDigest(string? value)
        => value is { Length: 71 }
            && value.StartsWith("sha256:", StringComparison.Ordinal)
            && value.AsSpan(7).IndexOfAnyExcept(
                "0123456789abcdef".AsSpan()) < 0;

    private static void RequireCommittedReadback(
        JsonElement receipt,
        string recordId,
        string operation,
        IReadOnlyDictionary<string, object?> row)
    {
        JsonElement affectedRows = RequiredProperty(receipt, "affectedRows");
        if (affectedRows.ValueKind != JsonValueKind.Array)
        {
            throw new InvalidOperationException("PocketBase receipt omitted its affected rows.");
        }
        JsonElement affected = affectedRows.EnumerateArray().SingleOrDefault(item =>
            string.Equals(RequiredString(item, "recordId"), recordId, StringComparison.Ordinal)
            && string.Equals(RequiredString(item, "operation"), operation, StringComparison.Ordinal));
        string committedDigest = RequiredString(affected, "digest");
        // Both digests come from the existing canonical product-row contract.
        // Readback can race a later writer; never attach that later row to this receipt.
        if (!IsProductDigest(committedDigest)
            || !string.Equals(committedDigest, RequiredRowDigest(row), StringComparison.Ordinal))
        {
            throw new InvalidOperationException(
                "The committed row could not be confirmed by its readback. Refresh and verify authoritative data before retrying.");
        }
    }

    private static string RequiredRowDigest(
        IReadOnlyDictionary<string, object?> row)
    {
        if (!row.TryGetValue("__vibetableDigest", out object? value)
            || value is not string digest
            || !IsProductDigest(digest))
        {
            throw new InvalidOperationException(
                "PocketBase row omitted its authoritative digest.");
        }
        return digest;
    }

    private static bool IsPocketBaseRecordId(string value)
        => value.Length == 15
            && value.All(character =>
                character is >= 'a' and <= 'z'
                or >= '0' and <= '9');

    private void ThrowIfDisposed() => ObjectDisposedException.ThrowIf(_disposed, this);
}
