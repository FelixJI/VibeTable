using System.Text.Json;
using VibeTable.Contracts;

namespace VibeTable.Desktop.Services;

public sealed partial class WorkspaceDocumentOsAdapter
{
    internal async Task<JsonElement> ReadUnlinkedRecordsAsync(
        RecordPageQuery query,
        WorkspaceWireScope? scope,
        CancellationToken cancellationToken)
    {
        JsonElement result = await ReadDocumentPageAsync(RequireRecordBinding(scope),
            "fileHistory.queryUnlinkedRecords", query, cancellationToken).ConfigureAwait(false);
        RequireExactProperties(result, "tableId", "offset", "matchedRecords", "linkedRecords", "version", "items");
        long matched = ReadPageCount(result, "matchedRecords");
        long linked = ReadPageCount(result, "linkedRecords");
        if (linked > matched)
            throw InvalidList();

        var ids = new HashSet<string>(StringComparer.Ordinal);
        foreach (JsonElement row in RecordRows(query, result, matched - linked))
        {
            RequireExactProperties(row, "recordId", "title", "summary");
            if (!ids.Add(ReadRecordLabel(query, row)))
                throw InvalidList();
        }
        return result;
    }

    internal async Task<JsonElement> ReadRecordPinsAsync(
        RecordPageQuery query,
        WorkspaceWireScope? scope,
        CancellationToken cancellationToken)
    {
        JsonElement result = await ReadDocumentPageAsync(RequireRecordBinding(scope),
            "fileHistory.queryRecordPins", query, cancellationToken).ConfigureAwait(false);
        RequireExactProperties(result, "tableId", "offset", "total", "version", "topologyRevision", "items");
        _ = ReadPageCount(result, "topologyRevision");
        var links = new HashSet<string>(StringComparer.Ordinal);
        foreach (JsonElement row in RecordRows(query, result, ReadPageCount(result, "total")))
        {
            RequireExactProperties(row, "linkId", "recordId", "title", "summary", "role", "documentId", "revisionId", "versions");
            _ = ReadRecordLabel(query, row);
            if (!links.Add(ReadListKey(row.GetProperty("linkId"))) ||
                ReadListKey(row.GetProperty("role")) is not ("reference" or "source" or "supporting" or "output"))
                throw InvalidList();
            _ = ReadRecordUuid(row.GetProperty("documentId"));
            Guid pin = ReadRecordUuid(row.GetProperty("revisionId"));
            JsonElement versions = row.GetProperty("versions");
            RequireExactProperties(versions, "relativePath", "pinned", "effective");
            Guid? pinned = ReadPinVersion(versions.GetProperty("pinned"));
            Guid? current = ReadPinVersion(versions.GetProperty("effective"));
            JsonElement path = versions.GetProperty("relativePath");
            // Missing documents and unavailable historical revisions are
            // explicit states. Neither grants permission to open current bytes.
            if (current is null)
            {
                if (path.ValueKind != JsonValueKind.Null || pinned is not null)
                    throw InvalidList();
            }
            else
            {
                _ = ReadListKey(path);
                if (current == pin || (pinned is not null && pinned != pin))
                    throw InvalidList();
            }
        }
        return result;
    }

    private static JsonElement.ArrayEnumerator RecordRows(RecordPageQuery query, JsonElement result, long total)
    {
        JsonElement rows = result.GetProperty("items");
        if (ReadListKey(result.GetProperty("tableId")) != query.RecordScope.TableId ||
            ReadPageCount(result, "offset") != query.Offset ||
            rows.ValueKind != JsonValueKind.Array ||
            rows.GetArrayLength() != Math.Clamp(total - query.Offset, 0, query.Limit))
            throw InvalidList();
        _ = ReadListKey(result.GetProperty("version"));
        return rows.EnumerateArray();
    }

    private static string ReadRecordLabel(RecordPageQuery query, JsonElement row)
    {
        static bool ValidLabel(JsonElement value, bool requested)
            => value.ValueKind == JsonValueKind.Null || (requested && value.ValueKind == JsonValueKind.String);

        if (!ValidLabel(row.GetProperty("title"), query.LabelFields.Count > 0) ||
            !ValidLabel(row.GetProperty("summary"), query.LabelFields.Count > 1))
            throw InvalidList();
        return ReadListKey(row.GetProperty("recordId"));
    }

    private static long ReadPageCount(JsonElement source, string name)
    {
        JsonElement value = source.GetProperty(name);
        return value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out long count)
            && count is >= 0 and <= 9_007_199_254_740_991 ? count : throw InvalidList();
    }

    private static Guid ReadRecordUuid(JsonElement value)
        => Guid.TryParseExact(ReadListKey(value), "D", out var id) && id != Guid.Empty ? id : throw InvalidList();

    private static Guid? ReadPinVersion(JsonElement value)
    {
        if (value.ValueKind == JsonValueKind.Null)
            return null;
        RequireExactProperties(value, "revisionId", "kind", "revisionOrdinal", "formalVersion", "localSequence");
        bool HasPositive(string name)
        {
            if (value.GetProperty(name).ValueKind == JsonValueKind.Null)
                return false;
            return ReadPageCount(value, name) > 0 ? true : throw InvalidList();
        }

        string kind = ReadListKey(value.GetProperty("kind"));
        long ordinal = ReadPageCount(value, "revisionOrdinal");
        bool formal = HasPositive("formalVersion");
        bool local = HasPositive("localSequence");
        if (kind is not ("formal" or "restore" or "autosave") ||
            (ordinal == 0 && !local) || formal != (ordinal > 0 && kind != "autosave"))
            throw InvalidList();
        return ReadRecordUuid(value.GetProperty("revisionId"));
    }
}
