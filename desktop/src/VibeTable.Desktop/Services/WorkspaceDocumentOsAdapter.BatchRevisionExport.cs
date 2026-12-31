using System.Text.Json;
using VibeTable.Contracts;

namespace VibeTable.Desktop.Services;

internal sealed record RecordPinSelection
{
    public required string EntryHandle { get; init; }
    public required JsonElement Pin { get; init; }
}

internal sealed record RecordPinExportRequest
{
    public required string Action { get; init; }
    public required RecordPageQuery Query { get; init; }
    public required string Version { get; init; }
    public required long TopologyRevision { get; init; }
    public required IReadOnlyList<RecordPinSelection> Selections { get; init; }

    public bool IsValid()
    {
        if (Action != "exportRevisions" || Query?.IsValid() != true || Query.Limit > 50 ||
            string.IsNullOrWhiteSpace(Version) || TopologyRevision < 0 ||
            Selections is not { Count: > 0 } || Selections.Count > Query.Limit) return false;
        var links = new HashSet<string>(StringComparer.Ordinal);
        return Selections.All(item => item is not null && !string.IsNullOrWhiteSpace(item.EntryHandle) &&
            item.Pin.ValueKind == JsonValueKind.Object && item.Pin.TryGetProperty("linkId", out var key) &&
            key.ValueKind == JsonValueKind.String && key.GetString() is { Length: > 0 } link && links.Add(link));
    }
}

public sealed partial class WorkspaceDocumentOsAdapter
{
    private sealed record PinCopy(Guid Document, Guid Revision, Guid Effective, string Path)
    {
        public RevisionExport? Export { get; set; }
    }

    internal async Task<object> ExportRecordPinsAsync(RecordPinExportRequest request, WorkspaceWireScope scope,
        Func<bool> isCurrentWorkspace)
    {
        if (Interlocked.CompareExchange(ref _exportingRevision, 1, 0) != 0)
            throw new DocumentFileOperationException("正在导出固定版。", "DOCUMENT_EXPORT_BUSY");
        PinCopy[] copies = [];
        try
        {
            var binding = RequireRecordBinding(scope);
            if (_diffCoordinator is null || !binding.RpcMethods.Contains(MaterializeDiffPairMethod) ||
                !binding.RpcMethods.Contains(AssertEffectiveRevisionMethod))
                throw new DocumentFileOperationException("固定版不可用。", "DOCUMENT_REVISION_UNAVAILABLE");

            void Authorize()
            {
                if (!isCurrentWorkspace() || _disposed || _bindingProvider() is not { } current ||
                    current.WorkspaceId != binding.WorkspaceId || current.SessionEpoch != binding.SessionEpoch ||
                    !ReferenceEquals(current.Gateway, binding.Gateway))
                    throw new DocumentFileOperationException("工作区会话已切换。", "DOCUMENT_SESSION_STALE");
                foreach (var item in request.Selections) _ = Resolve(item.EntryHandle, "diff", binding);
            }

            // The whole page is bound to the record query. Only exact selected rows may
            // contribute a copy, even when several records pin the same revision.
            async Task CheckPage(CancellationToken token)
            {
                Authorize();
                var page = await ReadRecordPinsAsync(request.Query, scope, token).ConfigureAwait(false);
                Authorize();
                if (page.GetProperty("version").GetString() != request.Version ||
                    page.GetProperty("topologyRevision").GetInt64() != request.TopologyRevision)
                    throw Changed();
                var rows = page.GetProperty("items").EnumerateArray()
                    .ToDictionary(row => ReadListKey(row.GetProperty("linkId")), StringComparer.Ordinal);
                foreach (var selected in request.Selections)
                {
                    if (!rows.TryGetValue(ReadListKey(selected.Pin.GetProperty("linkId")), out var row) ||
                        !JsonElement.DeepEquals(row, selected.Pin) ||
                        row.GetProperty("versions").GetProperty("pinned").ValueKind != JsonValueKind.Object)
                        throw Changed();
                }
            }

            PinCopy Bind(RecordPinSelection selected)
            {
                var descriptor = Resolve(selected.EntryHandle, "diff", binding);
                var versions = selected.Pin.GetProperty("versions");
                if (descriptor.DocumentId != ReadRecordUuid(selected.Pin.GetProperty("documentId")) ||
                    descriptor.RelativePath != versions.GetProperty("relativePath").GetString() ||
                    descriptor.EffectiveRevisionId is not Guid effective ||
                    effective != ReadRecordUuid(versions.GetProperty("effective").GetProperty("revisionId")))
                    throw Changed();
                return new PinCopy(descriptor.DocumentId, ReadRecordUuid(selected.Pin.GetProperty("revisionId")),
                    effective, descriptor.RelativePath);
            }

            // Resume on the caller's dispatcher for the native folder picker.
            await CheckPage(CancellationToken.None);
            copies = request.Selections.Select(Bind).DistinctBy(copy => (copy.Document, copy.Revision)).ToArray();
            string? directory = await _filePicker.PickFileAsync(
                DocumentFilePickPurpose.ExportFolder, null, CancellationToken.None).ConfigureAwait(false);
            Authorize();
            if (directory is null) return Receipt(cancelled: true);
            await CheckPage(CancellationToken.None).ConfigureAwait(false);
            var uses = new List<WorkspaceDocumentDiffCoordinator.RevisionUse>(copies.Length);
            foreach (var copy in copies)
            {
                copy.Export = new RevisionExport(binding, directory, copy.Path);
                uses.Add(new(copy.Document, copy.Revision, copy.Effective,
                    new RevisionCopyFormat(copy.Path, requireEffective: false), copy.Export));
            }
            await _diffCoordinator.UseRevisionsAsync(binding, uses, Authorize, _actions.Open, CheckPage)
                .ConfigureAwait(false);
            return Receipt();
        }
        catch (Exception error) when (copies.Any(copy => copy.Export is { Delivered: true } or { NeedsVerification: true }))
        {
            // Once a rename may have occurred, never substitute an all-or-nothing failure.
            return Receipt(failure: error switch
            {
                DocumentFileOperationException { Code: "DOCUMENT_EXPORT_OCCUPIED" or
                    "DOCUMENT_EXPORT_CONFLICT" or "DOCUMENT_PINS_CHANGED" or "DOCUMENT_REVISION_UNAVAILABLE" } file => file.Code,
                _ => "DOCUMENT_EXPORT_INTERRUPTED",
            });
        }
        finally
        {
            foreach (var copy in copies) copy.Export?.Dispose();
            Volatile.Write(ref _exportingRevision, 0);
        }

        object Receipt(bool cancelled = false, string? failure = null) => new
        {
            action = "exportRevisions", cancelled, failure,
            count = copies.Count(copy => copy.Export?.Delivered == true),
            items = copies.Select(copy => new
            {
                documentId = copy.Document, revisionId = copy.Revision,
                status = copy.Export switch
                {
                    { Delivered: true } => "delivered",
                    { NeedsVerification: true } => "unknown",
                    _ => "notDelivered",
                },
                fileName = copy.Export?.FileName,
            }).ToArray(),
        };

        static DocumentFileOperationException Changed()
            => new("记录或固定版已变化。", "DOCUMENT_PINS_CHANGED");
    }
}
