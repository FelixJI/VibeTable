using System.Text;
using System.Text.Json;

namespace VibeTable.Desktop.Services;

internal sealed partial class PluginSurfaceApi
{
    private const int DatasetBytes = 512 * 1024;
    internal TimeProvider DatasetClock { get; set; } = TimeProvider.System;
    private readonly object _datasetGate = new();
    private readonly Timer _datasetExpiry;
    private sealed record Dataset(JsonElement Content, JsonElement Validation, DateTimeOffset Expires, string RequestId);

    private async Task<(string Handle, Dataset Dataset, object Result)> OpenDatasetAsync(
        ProductSidecarGenerationSnapshot generation, PluginSurfaceSession surface, SurfaceState state,
        string requestId, JsonElement parameters, CancellationToken token)
    {
        ExactFile(parameters, "contract", "sources");
        lock (_datasetGate) CheckDatasetCapacity(state);
        JsonElement content = await CallAsync(surface, "dataset.open", parameters, token);
        if (Encoding.UTF8.GetByteCount(content.GetRawText()) > DatasetBytes || content.GetProperty("contract").GetString() != "vibetable.plugin-dataset.v1") throw Error("plugin_dataset_limit");
        var validation = JsonSerializer.SerializeToElement(new { contract = "vibetable.plugin-dataset.v1", sources = content.GetProperty("scope"), versions = content.GetProperty("versions") });
        var summaries = content.GetProperty("sources").EnumerateArray().Select(item => new
        { collection = item.GetProperty("collection"), fields = item.GetProperty("fields"), computedFields = item.GetProperty("computedFields"), filteredRows = item.GetProperty("filteredRows"), totalRows = item.GetProperty("totalRows"), complete = item.GetProperty("complete") }).ToArray();
        string handle = Guid.NewGuid().ToString("N");
        var versions = content.GetProperty("versions");
        var dataset = new Dataset(content, validation, DatasetClock.GetUtcNow().AddMinutes(5), requestId);
        var opened = new { contract = "vibetable.plugin-dataset.v1", datasetId = handle, versions, sources = summaries, expiresAt = dataset.Expires };
        if (DatasetFrameBytes(opened) > MaxBytes) throw Error("plugin_dataset_limit");
        try { EncodeCall(surface, "dataset.validate", validation, Guid.NewGuid().ToString("N"), null, null, null); }
        catch (PluginSurfacePolicyException e) when (e.Code == "plugin_message_too_large") { throw Error("plugin_dataset_limit"); }
        foreach (var source in content.GetProperty("sources").EnumerateArray())
        {
            if (DatasetFrameBytes(DatasetSummary(handle, source, versions)) > MaxBytes) throw Error("plugin_dataset_limit");
            int overhead = DatasetPageOverhead(handle, source, versions);
            if (overhead > MaxBytes || source.GetProperty("items").EnumerateArray().Any(row => ReplyBytes(row) > MaxBytes - overhead))
                throw Error("plugin_dataset_limit");
        }
        if (!generation.TryUseCurrent(() => _surfaces.TryUseCurrent(surface, () =>
        {
            lock (_datasetGate)
            {
                token.ThrowIfCancellationRequested();
                if (state.Lifetime.IsCancellationRequested) return false;
                CheckDatasetCapacity(state);
                return state.Datasets.TryAdd(handle, dataset);
            }
        }))) throw Error("plugin_session_stale");
        return (handle, dataset, opened);
    }

    private void CheckDatasetCapacity(SurfaceState state)
    {
        SweepDatasets();
        if (state.Datasets.Count >= 2 || _states.Values.Sum(item => item.Datasets.Count) >= 8) throw Error("plugin_dataset_limit");
    }

    private void SweepDatasets()
    {
        foreach (var state in _states.Values)
            foreach (var pair in state.Datasets)
                if (pair.Value.Expires <= DatasetClock.GetUtcNow()) RemoveDataset(state, pair.Key);
    }

    private void RemoveDataset(SurfaceState state, string handle)
    {
        lock (_datasetGate) state.Datasets.TryRemove(handle, out _);
    }

    private async Task ValidateDatasetAsync(PluginSurfaceSession surface, SurfaceState state, string handle, Dataset dataset, CancellationToken token)
    {
        try
        {
            if (!LiveDataset(state, handle, dataset)) throw Error("plugin_dataset_stale");
            var reply = await CallAsync(surface, "dataset.validate", dataset.Validation, token);
            token.ThrowIfCancellationRequested();
            if (!_surfaces.TryUseCurrent(surface, () => true)) throw Error("plugin_session_stale");
            if (!LiveDataset(state, handle, dataset) || reply.ValueKind != JsonValueKind.Object
                || !reply.TryGetProperty("valid", out var valid) || valid.ValueKind != JsonValueKind.True
                || reply.EnumerateObject().Count(property => property.NameEquals("valid")) != 1) throw Error("plugin_dataset_stale");
        }
        catch { RemoveDataset(state, handle); throw; }
    }

    private bool LiveDataset(SurfaceState state, string handle, Dataset dataset) =>
        dataset.Expires > DatasetClock.GetUtcNow() && state.Datasets.TryGetValue(handle, out var current) && ReferenceEquals(current, dataset);

    private void UseDatasetOwner(ProductSidecarGenerationSnapshot generation, PluginSurfaceSession surface,
        SurfaceState state, string handle, Dataset? dataset, CancellationToken token, Action? action = null)
    {
        token.ThrowIfCancellationRequested();
        if (generation.TryUseCurrent(() => _surfaces.TryUseCurrent(surface, () =>
        {
            lock (_datasetGate)
            {
                token.ThrowIfCancellationRequested();
                if (state.Lifetime.IsCancellationRequested) return false;
                if (dataset is null || !LiveDataset(state, handle, dataset)) throw Error("plugin_dataset_stale");
                token.ThrowIfCancellationRequested();
                action?.Invoke();
                return true;
            }
        }))) return;
        token.ThrowIfCancellationRequested();
        throw Error("plugin_session_stale");
    }

    // Subsequent request IDs can contain up to 128 UTF-16 units, each encoded as six ASCII bytes.
    private static int DatasetFrameBytes(object result) => Encoding.UTF8.GetByteCount(Reply("", result)) + 128 * 6;

    private static object DatasetSummary(string handle, JsonElement source, JsonElement versions) =>
        new { datasetId = handle, collection = source.GetProperty("collection"), versions, complete = source.GetProperty("summary").GetProperty("complete"), summary = source.GetProperty("summary") };

    private static object DatasetPage(string handle, JsonElement source, JsonElement versions, IEnumerable<JsonElement> items, int? nextOffset) =>
        new { datasetId = handle, collection = source.GetProperty("collection"), items, nextOffset, versions, complete = source.GetProperty("complete") };

    // The wider of the final null and any valid next offset bounds the fixed portion of every page.
    private static int DatasetPageOverhead(string handle, JsonElement source, JsonElement versions) =>
        DatasetFrameBytes(DatasetPage(handle, source, versions, [], Math.Max(1000, source.GetProperty("items").GetArrayLength())));

    private static (string Handle, Dataset Dataset) ReadDataset(SurfaceState state, string method, JsonElement parameters)
    {
        if (method == "dataset.page") ExactFile(parameters, "datasetId", "collection", "offset", "pageSize");
        else if (method == "dataset.export") ExactFile(parameters, "datasetId", "collection", "suggestedName");
        else ExactFile(parameters, "datasetId", "collection");
        string handle = parameters.GetProperty("datasetId").GetString() ?? throw Error("plugin_capability_invalid");
        if (!state.Datasets.TryGetValue(handle, out var dataset)) throw Error("plugin_dataset_stale");
        return (handle, dataset);
    }

    private async Task<object?> UseDatasetAsync(ProductSidecarGenerationSnapshot generation, PluginSurfaceSession surface,
        SurfaceState state, string method, (string Handle, Dataset Dataset) owner, JsonElement parameters, CancellationToken token)
    {
        var (handle, dataset) = owner;
        await ValidateDatasetAsync(surface, state, handle, dataset, token);
        string collection = parameters.GetProperty("collection").GetString() ?? throw Error("plugin_capability_invalid");
        JsonElement source = dataset.Content.GetProperty("sources").EnumerateArray().FirstOrDefault(item => item.GetProperty("collection").GetString() == collection);
        if (source.ValueKind != JsonValueKind.Object) throw Error("plugin_read_denied");
        var versions = dataset.Content.GetProperty("versions");
        if (method == "dataset.summary") return DatasetSummary(handle, source, versions);
        if (method == "dataset.export") return await ExportDatasetAsync(generation, surface, state, handle, dataset, source, parameters, token);
        int offset = parameters.GetProperty("offset").GetInt32(), size = parameters.GetProperty("pageSize").GetInt32();
        var rows = source.GetProperty("items");
        if (offset < 0 || offset > rows.GetArrayLength() || size < 1 || size > 200) throw Error("plugin_capability_invalid");
        int remaining = MaxBytes - DatasetPageOverhead(handle, source, versions);
        var page = new List<JsonElement>(size);
        foreach (var row in rows.EnumerateArray().Skip(offset).Take(size))
        {
            int bytes = ReplyBytes(row) + (page.Count == 0 ? 0 : 1);
            if (bytes > remaining) break;
            remaining -= bytes;
            page.Add(row);
        }
        int end = offset + page.Count;
        return DatasetPage(handle, source, versions, page, end == rows.GetArrayLength() ? null : end);
    }

    private async Task<object?> ExportDatasetAsync(ProductSidecarGenerationSnapshot generation, PluginSurfaceSession surface,
        SurfaceState state, string handle, Dataset dataset, JsonElement source, JsonElement parameters, CancellationToken token)
    {
        if (!source.GetProperty("complete").GetBoolean()) throw Error("plugin_dataset_pending");
        // The broker may keep a settled grant after the dataset is released.
        var owner = new WeakReference<Dataset>(dataset);
        void UseFileOwner(Action action)
        {
            owner.TryGetTarget(out var current);
            UseDatasetOwner(generation, surface, state, handle, current, token, action);
        }

        var picked = await HandleFileAsync(surface, state, "file.pickWrite", JsonSerializer.SerializeToElement(new
        { suggestedName = parameters.GetProperty("suggestedName").GetString(), mediaType = "text/csv" }), token, UseFileOwner);
        if (picked is null) return null;
        string grant = JsonSerializer.SerializeToElement(picked).GetProperty("grantId").GetString()!;
        if (!_surfaceFiles.TryGetValue(surface.SurfaceToken, out var ownedFiles) || !ownedFiles.TryGetValue(grant, out var file)) throw Error("plugin_session_stale");
        try
        {
            var fields = source.GetProperty("fields").EnumerateArray().Select(item => item.GetString()!).ToArray();
            var computedFields = source.GetProperty("computedFields").EnumerateArray().Select(item => item.GetString()!).ToHashSet(StringComparer.Ordinal);
            static string Csv(string text) => "\"" + text.Replace("\"", "\"\"", StringComparison.Ordinal) + "\"";
            var csv = new StringBuilder(string.Join(",", fields.Select(Csv))).Append("\r\n");
            foreach (var row in source.GetProperty("items").EnumerateArray())
            {
                csv.AppendJoin(",", fields.Select(field =>
                {
                    var cell = row.GetProperty(field);
                    if (computedFields.Contains(field)) cell = cell.GetProperty("value");
                    return Csv(cell.ValueKind == JsonValueKind.String ? cell.GetString()! : cell.GetRawText());
                })).Append("\r\n");
            }
            byte[] bytes = Encoding.UTF8.GetBytes(csv.ToString());
            // Reuse ordinary file grants and the existing atomic replacement boundary.
            for (int offset = 0; offset < bytes.Length; offset += 256 * 1024)
            {
                await ValidateDatasetAsync(surface, state, handle, dataset, token);
                int count = Math.Min(256 * 1024, bytes.Length - offset);
                await HandleFileAsync(surface, state, "file.write", JsonSerializer.SerializeToElement(new
                { grantId = grant, offset, base64 = Convert.ToBase64String(bytes, offset, count), finish = offset + count == bytes.Length }), token);
            }
            return JsonSerializer.SerializeToElement(new { committed = true, datasetId = handle, versions = dataset.Content.GetProperty("versions"), rowsWritten = source.GetProperty("items").GetArrayLength() });
        }
        finally { await RevokeSurfaceFileAsync(file); }
    }
}
