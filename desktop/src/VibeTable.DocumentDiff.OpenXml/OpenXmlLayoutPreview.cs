using System.IO.Compression;
using System.Text;
using System.Xml;
using VibeTable.Workspace.Diff;
using static VibeTable.DocumentDiff.OpenXml.OpenXmlReadSafety;

namespace VibeTable.DocumentDiff.OpenXml;

public sealed partial class OpenXmlDocumentDiffEngine
{
    // Only inert strings cross the bridge. Bound layout independently of XML size,
    // including sparse rows, repeated shared strings and empty paragraphs.
    private sealed class Preview
    {
        public List<object> Blocks { get; } = [];
        public bool Truncated { get; set; }
        private int _remaining = 16 * 1024;

        public string Take(string value)
        {
            if (value.Length > _remaining)
            {
                Truncated = true;
                if (_remaining > 0 && char.IsHighSurrogate(value[_remaining - 1])) _remaining--;
                value = value[.._remaining];
            }
            _remaining -= value.Length;
            return value;
        }
    }

    public static object ReadLayoutPreview(Stream input, bool workbook, CancellationToken token)
    {
        try
        {
            using var zip = new ZipArchive(input, ZipArchiveMode.Read, leaveOpen: true);
            var budget = ValidateArchive(zip);
            var preview = new Preview();
            if (workbook) ReadSheets(zip, budget, preview, token);
            else ReadBody(zip, budget, preview, token);
            if (preview.Blocks.Count > 0)
                return new { kind = workbook ? "workbook" : "document", blocks = preview.Blocks, truncated = preview.Truncated };
        }
        catch (Exception error) when (error is DiffBudgetExceededException or InvalidDataException or XmlException or NotSupportedException)
        {
            return new { kind = "unavailable" };
        }
        return new { kind = "unavailable" };
    }

    private static void ReadBody(ZipArchive zip, ExpandedByteBudget budget, Preview preview, CancellationToken token)
    {
        using var stream = OpenBoundedEntry(zip.GetEntry("word/document.xml") ?? throw new InvalidDataException(), budget);
        using var reader = XmlReader.Create(stream, SecureXmlSettings());
        var visible = new VisibleTextBudget();
        var text = new StringBuilder();
        List<List<string>>? rows = null;
        List<string>? row = null;
        bool heading = false;
        int count = 0;
        while (!preview.Truncated && reader.Read())
        {
            token.ThrowIfCancellationRequested();
            if (reader.NamespaceURI != WordNamespace) continue;
            if (reader.NodeType == XmlNodeType.Element)
            {
                switch (reader.LocalName)
                {
                    case "p" or "tc": break;
                    case "tbl":
                        if (rows != null) throw new NotSupportedException();
                        rows = [];
                        preview.Blocks.Add(new { type = "table", rows });
                        break;
                    case "tr" when rows != null:
                        row = [];
                        rows.Add(row);
                        break;
                    case "pStyle":
                        string? style = reader.GetAttribute("val", WordNamespace);
                        heading = style == "Title" || style?.StartsWith("Heading", StringComparison.OrdinalIgnoreCase) == true;
                        break;
                    case "t": AppendElementText(reader, text, visible); break;
                    case "tab": text.Append('\t'); break;
                    case "br": text.Append('\n'); break;
                    default: continue;
                }
                if (++count > 4096) preview.Truncated = true;
            }
            if (reader.NodeType != XmlNodeType.EndElement && !reader.IsEmptyElement) continue;
            switch (reader.LocalName)
            {
                case "p":
                    if (row != null) text.Append('\n');
                    else
                    {
                        preview.Blocks.Add(new { type = heading ? "heading" : "paragraph", text = preview.Take(text.ToString()) });
                        text.Clear();
                    }
                    heading = false;
                    break;
                case "tc" when row != null:
                    row.Add(preview.Take(text.ToString().TrimEnd('\n')));
                    text.Clear();
                    break;
                case "tr": row = null; break;
                case "tbl": rows = null; break;
                default: continue;
            }
            if (++count > 4096) preview.Truncated = true;
        }
    }

    private static IEnumerable<(string Name, ZipArchiveEntry Entry)> Worksheets(ZipArchive zip, ExpandedByteBudget budget, CancellationToken token)
    {
        if (zip.GetEntry("xl/workbook.xml") is not { } book ||
            zip.GetEntry("xl/_rels/workbook.xml.rels") is not { } relationships)
        {
            foreach (var entry in zip.Entries.Where(e => e.FullName.StartsWith("xl/worksheets/", StringComparison.Ordinal)
                && e.FullName.EndsWith(".xml", StringComparison.Ordinal)))
                yield return (Path.GetFileNameWithoutExtension(entry.Name), entry);
            yield break;
        }
        var targets = new Dictionary<string, ZipArchiveEntry>();
        using var links = OpenBoundedEntry(relationships, budget);
        using var rel = XmlReader.Create(links, SecureXmlSettings());
        while (rel.Read())
        {
            token.ThrowIfCancellationRequested();
            if (rel.NodeType != XmlNodeType.Element || rel.LocalName != "Relationship" ||
                rel.GetAttribute("TargetMode") == "External" || rel.GetAttribute("Id") is not string id ||
                rel.GetAttribute("Target") is not string target) continue;
            string path = target.StartsWith('/') ? target[1..] : "xl/" + target;
            if (path.StartsWith("xl/worksheets/", StringComparison.Ordinal) && zip.GetEntry(path) is { } part)
                targets[id] = part;
        }
        using var stream = OpenBoundedEntry(book, budget);
        using var reader = XmlReader.Create(stream, SecureXmlSettings());
        while (reader.Read())
        {
            token.ThrowIfCancellationRequested();
            if (reader.NodeType != XmlNodeType.Element || reader.LocalName != "sheet" ||
                reader.GetAttribute("state") is "hidden" or "veryHidden") continue;
            var id = reader.GetAttribute("id", "http://schemas.openxmlformats.org/officeDocument/2006/relationships");
            if (id != null && targets.TryGetValue(id, out var entry))
                yield return (reader.GetAttribute("name") ?? entry.Name, entry);
        }
    }

    private static void ReadSheets(ZipArchive zip, ExpandedByteBudget budget, Preview preview, CancellationToken token)
    {
        var shared = zip.GetEntry("xl/sharedStrings.xml") is { } strings ? ReadSharedStrings(strings, budget, token) : [];
        bool clipped = false;
        var visible = new VisibleTextBudget();
        foreach (var (name, entry) in Worksheets(zip, budget, token))
        {
            if (preview.Blocks.Count >= 12 || preview.Truncated) { preview.Truncated = true; break; }
            using var stream = OpenBoundedEntry(entry, budget);
            using var reader = XmlReader.Create(stream, SecureXmlSettings());
            var rows = new List<List<string>>();
            preview.Blocks.Add(new { type = "sheet", name = preview.Take(name), rows });
            List<string>? row = null;
            int number = 0;
            while (!preview.Truncated && reader.Read())
            {
                token.ThrowIfCancellationRequested();
                if (reader.NodeType != XmlNodeType.Element || reader.NamespaceURI != SpreadsheetNamespace) continue;
                if (reader.LocalName == "row")
                {
                    if (rows.Count == 100) { clipped = true; break; }
                    number = int.TryParse(reader.GetAttribute("r"), out int index) ? index : number + 1;
                    row = [number.ToString(System.Globalization.CultureInfo.InvariantCulture)];
                    rows.Add(row);
                }
                if (reader.LocalName != "c" || row == null) continue;
                int column = 0;
                foreach (char ch in reader.GetAttribute("r") ?? "")
                {
                    if (ch is < 'A' or > 'Z' || column > 32) break;
                    column = column * 26 + ch - 'A' + 1;
                }
                if (column == 0) column = row.Count;
                if (column > 32 || column < row.Count) { clipped = true; continue; }
                while (row.Count < column) row.Add("");
                row.Add(preview.Take(ReadCell(reader, shared, visible, token) ?? ""));
            }
        }
        preview.Truncated |= clipped;
    }
}
