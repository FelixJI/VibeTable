using System.IO;
using System.Text.Json;

namespace VibeTable.Desktop.Services;

internal sealed partial class PluginSurfaceApi
{
    private sealed record AttachmentStages(ProductSidecarGenerationSnapshot Generation, string[] Handles);

    private async Task<object?> HandleAttachmentAsync(PluginSurfaceSession surface, SurfaceState state,
        string method, JsonElement parameters, CancellationToken token)
    {
        if (method == "attachments.read")
        {
            ExactFile(parameters, "attachmentId", "offset");
            return await CallAsync(surface, "attachment.read", parameters, token);
        }
        if (method == "attachments.list")
        {
            ExactFile(parameters, "collection", "recordId", "fieldId");
            return await CallAsync(surface, "attachment.list", parameters, token);
        }
        ExactFile(parameters, "collection", "recordId", "fieldId", "expectedDigest", "removeAttachmentIds", "addFile");
        if (_files is null || _fileHost is null || _pickFile is null) throw Error("plugin_write_denied");
        string collection = parameters.GetProperty("collection").GetString()!;
        string record = parameters.GetProperty("recordId").GetString()!;
        string field = parameters.GetProperty("fieldId").GetString()!;
        var removeIds = parameters.GetProperty("removeAttachmentIds");
        if (removeIds.ValueKind != JsonValueKind.Array || removeIds.GetArrayLength() > 8) throw Error("plugin_capability_invalid");
        var removed = removeIds.EnumerateArray().Select(id => id.GetString()).ToArray();
        if (removed.Any(id => id is null || id.Length is 0 or > 2048)) throw Error("plugin_file_denied");
        var generation = _generation() ?? throw Error("plugin_session_stale");
        var handles = new List<string>();
        HostSessionFileBroker broker = _files();
        string runId = "plugin-attachment-" + Guid.NewGuid().ToString("N");
        try
        {
            if (parameters.GetProperty("addFile").GetBoolean())
            {
                await AuthorizeFileAsync(surface, false, token);
                // Check the canonical field/record grant before showing a native picker.
                await CallAsync(surface, "attachment.list", JsonSerializer.SerializeToElement(new { collection, recordId = record, fieldId = field }), token);
                string? path = await _pickFile(() => _fileHost.SelectAttachmentSources(replacement: true).Paths.SingleOrDefault());
                if (path is null) return null;
                var descriptor = await broker.IssueAsync(path, false, runId, token, ownerCommit: action =>
                    generation.TryUseCurrent(() => _surfaces.TryUseCurrent(surface, () =>
                    { if (state.Lifetime.IsCancellationRequested) return false; action(); return true; })));
                string grantId = descriptor.GetProperty("grantId").GetString()!;
                var opened = await broker.HandleAsync("openRead", JsonSerializer.SerializeToElement(new { grantId, runId }), token);
                string transferId = opened.GetProperty("transferId").GetString()!;
                using var content = new MemoryStream();
                try
                {
                    for (; ; )
                    {
                        await AuthorizeFileAsync(surface, false, token);
                        var block = await broker.HandleAsync("read", JsonSerializer.SerializeToElement(new { transferId, maxBytes = 256 * 1024 }), token);
                        byte[] bytes = Convert.FromBase64String(block.GetProperty("base64").GetString()!);
                        if (content.Length + bytes.Length > 1024 * 1024) throw Error("plugin_file_limit");
                        content.Write(bytes);
                        if (block.GetProperty("eof").GetBoolean()) break;
                    }
                }
                finally { await broker.HandleAsync("closeRead", JsonSerializer.SerializeToElement(new { transferId }), CancellationToken.None); }
                string handle = "plugin-upload-" + Guid.NewGuid().ToString("N");
                handles.Add(handle); // Remember before send: a lost stage reply must still be dropped.
                await CallAsync(surface, "attachment.stage", JsonSerializer.SerializeToElement(new
                {
                    collection,
                    recordId = record,
                    fieldId = field,
                    handle,
                    fileGrantId = grantId,
                    runId,
                    name = descriptor.GetProperty("displayName").GetString(),
                    base64 = Convert.ToBase64String(content.ToArray())
                }), token);
            }
            if (handles.Count == 0 && removed.Length == 0) throw Error("plugin_capability_invalid");
            if (state.Plans.Count >= 8) throw Error("plugin_plan_limit");
            var plan = JsonSerializer.SerializeToElement(new
            {
                contract = "vibetable.surface-mutation-plan.v1",
                collection,
                schemaRevision = (await CallAsync(surface, "data.describe", JsonSerializer.SerializeToElement(new
                { accepts = new[] { "vibetable.plugin-data.v2" }, collection }), token)).GetProperty("schemaRevision").GetString(),
                operations = new[] { new { kind = "setAttachments", primaryKey = record, expectedDigest = parameters.GetProperty("expectedDigest").GetString(),
                    fieldId = field, uploadHandles = handles.ToArray(), removeAttachmentIds = removed } }
            });
            await CallAsync(surface, "mutation.preview", plan, token);
            string planId = Guid.NewGuid().ToString("N");
            var cleanup = new AttachmentStages(generation, handles.ToArray());
            if (!_surfaces.TryUseCurrent(surface, () => !state.Lifetime.IsCancellationRequested && state.Plans.Count < 8
                && state.Plans.TryAdd(planId, new Plan(plan, 1, DateTimeOffset.UtcNow.AddMinutes(2), Attachments: cleanup)))) throw Error("plugin_session_stale");
            handles.Clear();
            return new { planId, affectedCount = 1 };
        }
        finally
        {
            await broker.RevokeRunAsync(runId);
            if (handles.Count > 0) await DropAttachmentStagesAsync(surface, new(generation, handles.ToArray()));
        }
    }
    private async Task DropAttachmentStagesAsync(PluginSurfaceSession surface, AttachmentStages? stages)
    {
        if (stages is null || stages.Handles.Length == 0) return;
        try
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            await CallAsync(surface, "attachment.drop", JsonSerializer.SerializeToElement(new { handles = stages.Handles }), deadline.Token, auditGeneration: stages.Generation);
        }
        catch (Exception error) { System.Diagnostics.Trace.TraceWarning($"Plugin attachment stage cleanup unavailable: {error}"); }
    }
}
