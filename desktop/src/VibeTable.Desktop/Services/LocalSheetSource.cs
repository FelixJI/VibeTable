using System.IO;
using System.Text.Json;
using VibeTable.Infrastructure.Rpc;

namespace VibeTable.Desktop.Services;

/// <summary>The worker supplies only literal values. This adapter owns the
/// immutable source of both preview and execution, independent of the file.</summary>
internal static class LocalSheetSource
{
    private const string TableId = "sheet";

    internal static NativeSourceConnection Parse(string type, string fileName, JsonElement wire,
        CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (wire.ValueKind != JsonValueKind.Object || wire.EnumerateObject().Count() != 3
            || !wire.TryGetProperty("sheet", out var sheet)
            || !(type == "csv" && sheet.ValueKind == JsonValueKind.Null
                || type == "xlsx" && sheet.ValueKind == JsonValueKind.String
                    && !string.IsNullOrWhiteSpace(sheet.GetString()))
            || !wire.TryGetProperty("headers", out var headers) || headers.ValueKind != JsonValueKind.Array
            || headers.GetArrayLength() is < 1 or > 512
            || !wire.TryGetProperty("rows", out var rows) || rows.ValueKind != JsonValueKind.Array
            || rows.GetArrayLength() > 1000)
            throw new JsonException("Invalid local worksheet.");

        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var fields = new HostSourceImportField[headers.GetArrayLength()];
        int column = 0;
        foreach (var item in headers.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String || item.GetString() is not { } name
                || name.Length == 0 || name.Trim() != name || name.IndexOfAny(['\0', '\r', '\n']) >= 0
                || !names.Add(name))
                throw new JsonException("Invalid column name.");
            // The Go planner sorts IDs lexically. Preserve the original column
            // and record order past 9, 99 and 999.
            fields[column] = new($"f{column + 1:D3}", name, "text", "text", false, []);
            column++;
        }

        var records = new HostSourceImportRecord[rows.GetArrayLength()];
        var sample = new List<string?[]>();
        int number = 0;
        foreach (var row in rows.Clone().EnumerateArray())
        {
            token.ThrowIfCancellationRequested();
            if (row.ValueKind != JsonValueKind.Array || row.GetArrayLength() != fields.Length)
                throw new JsonException("Invalid row width.");
            var values = new Dictionary<string, JsonElement>(fields.Length, StringComparer.Ordinal);
            column = 0;
            foreach (var cell in row.EnumerateArray())
            {
                if (cell.ValueKind is not (JsonValueKind.String or JsonValueKind.Null))
                    throw new JsonException("Expected a literal cell.");
                values.Add(fields[column++].Id, cell);
            }
            if (number < 5) sample.Add(row.EnumerateArray().Select(cell => cell.GetString()).ToArray());
            records[number] = new($"r{number + 1:D4}", values);
            number++;
        }

        string title = Path.GetFileNameWithoutExtension(fileName).Trim();
        if (title.Length == 0) title = "新建数据表";
        string version = Guid.NewGuid().ToString("N");
        string now = DateTimeOffset.UtcNow.ToString("O");
        var table = new HostSourceImportTable(TableId, title, version, fields[0].Id, fields, records);
        var snapshot = new HostSourceImportSnapshot(type, version, fileName, version,
            new(now, now, "snapshot"), [table], []);
        var view = new NativeSourceTable(TableId, title, fields.Select(field =>
            new NativeSourceField(field.Id, field.Name, field.Kind, field.ValueKind)).ToArray());
        return new(fileName, [view],
            ids => ids is [TableId] ? new Provider(snapshot) : throw new ArgumentException("Unknown sheet."),
            () => { }, Sample: new(sheet.GetString(), records.Length, sample.ToArray()));
    }

    internal static string DiagnosticLocation(NativeSourceConnection connection, JsonElement item)
    {
        if (connection.Sample is not { } sample || connection.Tables is not [var table]) return "";
        var parts = new List<string>();
        // IDs refer to logical records. A quoted CSV value may span physical lines.
        if (item.TryGetProperty("recordId", out var record) && record.GetString() is { } id
            && id.StartsWith('r') && int.TryParse(id.AsSpan(1), out int row) && row > 0 && row <= sample.Total)
            parts.Add(sample.Sheet is null ? $"第 {row} 条数据" : $"工作表第 {row + 1} 行");
        if (item.TryGetProperty("fieldId", out var field))
        {
            string? fieldId = field.GetString();
            int column = Array.FindIndex(table.Fields, value => value.Id == fieldId);
            if (column >= 0)
            {
                string name = table.Fields[column].Name;
                // Keep the remedy visible even when the header itself is too long.
                parts.Add(name.Length > 64 ? $"第 {column + 1} 列" : $"第 {column + 1} 列「{name}」");
            }
        }
        return string.Join("，", parts);
    }

    internal static string DescribeError(Exception error)
    {
        if (error is HostPathGrantException or IOException or UnauthorizedAccessException)
            return "文件不可用或选择已过期。请关闭窗口，检查文件并重新选择。";
        if (error is RpcRemoteException { ErrorData: { ValueKind: JsonValueKind.Object } data }
            && data.TryGetProperty("code", out var code) && code.ValueKind == JsonValueKind.String)
        {
            string location = data.TryGetProperty("row", out var row) && row.ValueKind == JsonValueKind.Number
                && row.TryGetInt32(out int index) && index > 0 ? $"第 {index} 行" : "";
            return code.GetString() switch
            {
                "import_invalid_encoding" => "请将 CSV 另存为 UTF-8 编码，再重新选择文件。",
                "import_invalid_csv" => "CSV 格式有误。请检查分隔符和引号，再重新选择文件。",
                "import_sheet_header" => "请在首行填写 1 至 512 个列名。列名不能为空、换行或重复。",
                "import_sheet_width" => $"{location}与首行的列数不一致。请核对列名和数据列。",
                "import_sheet_literal" => $"{location}含有公式或错误值。请先粘贴为普通值，再重新选择文件。",
                "import_unsupported_excel_time" or "import_ambiguous_excel_date" =>
                    $"{location}含有无法准确转换的时间或日期。请先改为文本。",
                "import_row_limit" => "每次最多新建 1,000 条记录。请拆分文件后重新选择。",
                "import_source_expansion_limit" or "import_preview_oversize" =>
                    "文件或内容过大。请拆分文件，确保 CSV 不超过 4 MiB、工作簿不超过 32 MiB，解析结果小于 4 MiB。",
                "import_empty_workbook" or "import_sheet_invalid" or "import_unsupported_format" =>
                    "无法读取此文件。请重新导出 UTF-8 CSV 或 Excel 工作簿，并选中要导入的工作表后保存。",
                _ => "文件不可用或读取失败。请检查文件后重新选择。",
            };
        }
        return "无法读取文件或完成预检。请检查文件并重新选择，未确认的导入不会写入数据。";
    }

    private sealed class Provider(HostSourceImportSnapshot snapshot) : IHostSourceImportProvider
    {
        public Task<HostSourceImportSnapshot> ReadAsync(CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            return Task.FromResult(snapshot);
        }

        public Task<HostSourceImportObservation> ObserveAsync(CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            return Task.FromResult(new HostSourceImportObservation(snapshot.Version,
                new Dictionary<string, string> { [TableId] = snapshot.Version }));
        }

        public Task<Stream> OpenAttachmentAsync(HostSourceImportAttachment attachment, CancellationToken token)
            => throw new NotSupportedException("A local worksheet has no attachments.");

        public void Dispose() { }
    }
}
