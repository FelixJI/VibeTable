using System.Text.Json;
using System.Text.Json.Serialization.Metadata;

namespace VibeTable.Workspace.Diff;

public enum DocumentDiffSourceKind { Lines, Paragraph, Cell, Formula, CellValue, LocationOnly }

public sealed record DocumentDiffSourceAnchor(DocumentDiffLocation Location, int LineCount = 1, bool Missing = false);

public sealed record DocumentDiffSourceContext(DocumentDiffSourceKind Kind,
    DocumentDiffSourceAnchor? Before, DocumentDiffSourceAnchor? After);

/// <summary>Private session JSONL. The V2 page serializer omits source anchors.</summary>
public static class DocumentDiffChangeIndex
{
    private static readonly JsonSerializerOptions Options = CreateOptions();

    public static byte[] Serialize(DocumentDiffChange change) =>
        JsonSerializer.SerializeToUtf8Bytes(change, Options);

    public static DocumentDiffChange Deserialize(string line) =>
        JsonSerializer.Deserialize<DocumentDiffChange>(line, Options)
        ?? throw new JsonException("Missing change index entry.");

    private static JsonSerializerOptions CreateOptions()
    {
        var resolver = new DefaultJsonTypeInfoResolver();
        resolver.Modifiers.Add(type =>
        {
            if (type.Type != typeof(DocumentDiffChange)) return;
            var field = type.CreateJsonPropertyInfo(typeof(DocumentDiffSourceContext), "source");
            field.Get = value => ((DocumentDiffChange)value).SourceContext;
            field.Set = (value, context) => ((DocumentDiffChange)value).SourceContext = (DocumentDiffSourceContext?)context;
            field.ShouldSerialize = (_, context) => context is not null;
            type.Properties.Add(field);
        });
        return new(JsonSerializerDefaults.Web) { TypeInfoResolver = resolver };
    }
}
