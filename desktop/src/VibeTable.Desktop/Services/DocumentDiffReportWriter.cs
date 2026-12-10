using System.Globalization;
using System.IO;
using System.Net;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Unicode;
using VibeTable.Workspace.Diff;

namespace VibeTable.Desktop.Services;

/// <summary>
/// Renders one comparison session as a self-contained offline report. Every
/// renderer-visible string (run text, headings, sheet names, paths) is encoded
/// at the output boundary: the HTML document carries no scripts, links, or
/// external resources, and the JSON document escapes HTML-sensitive characters.
/// </summary>
internal static class DocumentDiffReportWriter
{
    public const int ReportVersion = 1;
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private static readonly UTF8Encoding Utf8 = new(encoderShouldEmitUTF8Identifier: false);

    public static IDocumentDiffReportSink Create(string format, Stream stream)
        => format == "html" ? new HtmlSink(stream) : new JsonSink(stream);

    /// <summary>
    /// File name for an exported report: document stem, both revision
    /// prefixes, a local timestamp, and the format extension.
    /// </summary>
    public static string SuggestFileName(string relativePath, DocumentDiffSession session, string format, DateTimeOffset now)
    {
        string stem = Path.GetFileNameWithoutExtension(relativePath);
        foreach (char invalid in Path.GetInvalidFileNameChars())
            stem = stem.Replace(invalid, '_');
        if (string.IsNullOrWhiteSpace(stem)) stem = "document";
        string timestamp = now.ToLocalTime().ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture);
        string suffix = $".diff.{session.HistoricalRevisionId.ToString("N")[..8]}-{session.EffectiveRevisionId.ToString("N")[..8]}.{timestamp}.{format}";
        const int MaxWindowsFileNameLength = 255;
        int stemBudget = MaxWindowsFileNameLength - suffix.Length;
        if (stem.Length > stemBudget)
        {
            // The component limit counts UTF-16 code units, including both halves of a surrogate pair.
            if (char.IsSurrogatePair(stem, stemBudget - 1)) stemBudget--;
            stem = stem[..stemBudget];
        }
        return stem + suffix;
    }

    private static string Timestamp(DateTimeOffset value)
        => value.ToUniversalTime().ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture) + " UTC";

    private static string Html(string value)
        => WebUtility.HtmlEncode(value.Replace('\0', '\uFFFD'));

    private static void AppendSnippet(StringBuilder builder, DocumentDiffRichSnippet? snippet)
    {
        if (snippet is null)
        {
            builder.Append("<p class=\"none\">—</p>");
            return;
        }
        builder.Append("<pre>");
        foreach (DocumentDiffRichRun run in snippet.Runs)
        {
            builder.Append("<span class=\"").Append(run.Role switch
            {
                DocumentDiffRichRunRole.Inserted => "ins",
                DocumentDiffRichRunRole.Deleted => "del",
                DocumentDiffRichRunRole.Changed => "chg",
                _ => "ctx",
            }).Append('"');
            string style = DocumentDiffReportLabels.Style(run);
            if (style.Length > 0) builder.Append(" title=\"").Append(Html(style)).Append('"');
            builder.Append('>').Append(Html(run.Text)).Append("</span>");
        }
        builder.Append("</pre>");
    }

    private static void AppendStyles(StringBuilder builder, string label, DocumentDiffRichSnippet? snippet)
    {
        if (snippet is null) return;
        string styles = string.Join(" · ", snippet.Runs.Select(DocumentDiffReportLabels.Style)
            .Where(style => style.Length > 0).Distinct(StringComparer.Ordinal));
        if (styles.Length == 0) return;
        builder.Append("<p class=\"style\">").Append(label).Append("：").Append(Html(styles)).Append("</p>");
    }

    private sealed class HtmlSink(Stream stream) : IDocumentDiffReportSink
    {
        private int _ordinal;

        public async ValueTask WriteHeaderAsync(DocumentDiffReportHeader header, CancellationToken cancellationToken)
        {
            var builder = new StringBuilder(4096);
            builder.Append("<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"utf-8\">\n");
            builder.Append("<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'\">\n");
            builder.Append("<meta name=\"referrer\" content=\"no-referrer\">\n");
            builder.Append("<title>").Append(Html("文档差异报告：" + header.RelativePath)).Append("</title>\n");
            builder.Append("<style>")
                .Append(":root{color-scheme:light;color:#222;background:#fff;font-family:\"Segoe UI\",\"Microsoft YaHei\",system-ui,sans-serif}")
                .Append("body{margin:24px;max-width:1100px;line-height:1.5}")
                .Append("h1{font-size:1.3em}h2{font-size:1.1em;margin-top:1.4em}h3{font-size:1em;margin:.2em 0}h4{margin:.4em 0 .2em;font-size:.9em;color:#666}")
                .Append("dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 14px}dt{color:#666}dd{margin:0;overflow-wrap:anywhere}")
                .Append("code{overflow-wrap:anywhere}")
                .Append(".coverage li.partial::before{content:\"◐ \"}.coverage li.not-covered{color:#b00020}")
                .Append("article.change{border:1px solid #ccc;border-radius:6px;padding:10px 14px;margin:10px 0}")
                .Append(".columns{display:grid;grid-template-columns:1fr 1fr;gap:12px}")
                .Append("pre{white-space:pre-wrap;overflow-wrap:anywhere;background:rgba(127,127,127,.12);padding:8px;margin:.2em 0}")
                .Append(".ins{background:#c8f0c8}.del{background:#f8cccc;text-decoration:line-through}.chg{background:#fff0b3}")
                .Append(".style,.confidence,.location{color:#555;font-size:.9em}.none{color:#666}")
                .Append(".warn{color:#b00020}footer{color:#666;margin-top:2em;border-top:1px solid #ccc;padding-top:8px}")
                .Append("</style>\n</head>\n<body>\n");
            builder.Append("<h1>文档差异报告</h1>\n<section class=\"meta\"><dl>\n");
            builder.Append("<dt>文件</dt><dd>").Append(Html(header.RelativePath)).Append("</dd>\n");
            builder.Append("<dt>工作区</dt><dd>").Append(header.WorkspaceId.ToString("D")).Append("</dd>\n");
            builder.Append("<dt>工作区会话纪元</dt><dd>").Append(header.SessionEpoch.ToString(CultureInfo.InvariantCulture)).Append("</dd>\n");
            builder.Append("<dt>比较会话</dt><dd>").Append(header.Session.SessionId.ToString("D")).Append("</dd>\n");
            builder.Append("<dt>历史版本</dt><dd>").Append(header.Session.HistoricalRevisionId.ToString("D")).Append("</dd>\n");
            builder.Append("<dt>当前版本</dt><dd>").Append(header.Session.EffectiveRevisionId.ToString("D")).Append("</dd>\n");
            builder.Append("<dt>比较引擎</dt><dd>").Append(Html(DocumentDiffReportLabels.Provider(header.Session))).Append("</dd>\n");
            builder.Append("<dt>导出时间</dt><dd>").Append(Html(Timestamp(header.ExportedAt))).Append("</dd>\n");
            builder.Append("<dt>引擎结果截断</dt><dd>").Append(header.Session.Coverage.Truncated ? "是" : "否").Append("</dd>\n");
            builder.Append("<dt>变化统计</dt><dd>").Append(Html(DocumentDiffReportLabels.Summary(header.Session.Summary))).Append("</dd>\n");
            builder.Append("</dl></section>\n");
            builder.Append("<section class=\"coverage\"><h2>覆盖度</h2><ul class=\"coverage\">\n");
            foreach (DocumentDiffCoverageEntry entry in header.Session.Coverage.Areas)
            {
                builder.Append("<li class=\"").Append(DocumentDiffReportLabels.StatusClass(entry.Status)).Append("\">")
                    .Append(Html(DocumentDiffReportLabels.Area(entry.Area))).Append("：")
                    .Append(Html(DocumentDiffReportLabels.Status(entry.Status))).Append("</li>\n");
            }
            builder.Append("</ul>\n");
            foreach (DocumentDiffWarning warning in header.Session.Warnings)
                builder.Append("<p class=\"warn\">限制：").Append(Html(DocumentDiffReportLabels.Warning(warning))).Append("</p>\n");
            if (header.Session.Summary.TotalChangeGroups == 0 && !header.Session.Coverage.Truncated)
                builder.Append("<p>在本次比较覆盖的范围内未发现差异。</p>\n");
            builder.Append("</section>\n<section class=\"changes\"><h2>变化</h2>\n");
            await WriteAsync(builder, cancellationToken).ConfigureAwait(false);
        }

        public async ValueTask WriteChangesAsync(
            IReadOnlyList<DocumentDiffChange> changes,
            CancellationToken cancellationToken)
        {
            var builder = new StringBuilder(changes.Count * 512);
            foreach (DocumentDiffChange change in changes)
            {
                _ordinal++;
                builder.Append("<article class=\"change\" id=\"change-").Append(change.ChangeId.ToString("N")).Append("\">\n");
                builder.Append("<h3>#").Append(_ordinal.ToString(CultureInfo.InvariantCulture)).Append(' ')
                    .Append(Html(DocumentDiffReportLabels.Kind(change.Kind))).Append(" · ")
                    .Append(Html(DocumentDiffReportLabels.Location(change.Location))).Append("</h3>\n");
                builder.Append("<p class=\"location\"><code>")
                    .Append(Html(DocumentDiffReportLabels.RawLocation(change.Location))).Append("</code></p>\n");
                builder.Append("<div class=\"columns\">\n<div><h4>修订前</h4>");
                AppendSnippet(builder, change.Before);
                builder.Append("</div>\n<div><h4>当前版本</h4>");
                AppendSnippet(builder, change.After);
                builder.Append("</div>\n</div>\n");
                AppendStyles(builder, "修订前样式", change.Before);
                AppendStyles(builder, "当前版本样式", change.After);
                builder.Append("<p class=\"confidence\">置信度：")
                    .Append(Html(DocumentDiffReportLabels.Confidence(change.Confidence))).Append("</p>\n");
                builder.Append("</article>\n");
            }
            await WriteAsync(builder, cancellationToken).ConfigureAwait(false);
        }

        public async ValueTask WriteFooterAsync(DocumentDiffReportFooter footer, CancellationToken cancellationToken)
        {
            var builder = new StringBuilder(512);
            builder.Append("</section>\n<footer>VibeTable 差异报告 · ")
                .Append(footer.Complete ? "导出完成。" : "导出未完成。")
                .Append("从首条起分页读取 ")
                .Append(footer.PagesRead.ToString(CultureInfo.InvariantCulture)).Append(" 页，共 ")
                .Append(footer.ChangeCount.ToString(CultureInfo.InvariantCulture)).Append(" 条。");
            builder.Append("</footer>\n</body>\n</html>\n");
            await WriteAsync(builder, cancellationToken).ConfigureAwait(false);
        }

        public void Dispose() { }

        private async ValueTask WriteAsync(StringBuilder builder, CancellationToken cancellationToken)
        {
            byte[] bytes = Utf8.GetBytes(builder.ToString());
            await stream.WriteAsync(bytes, cancellationToken).ConfigureAwait(false);
        }
    }

    private sealed class JsonSink(Stream stream) : IDocumentDiffReportSink
    {
        private static readonly JavaScriptEncoder Encoder = JavaScriptEncoder.Create(UnicodeRanges.All);
        private readonly Utf8JsonWriter _writer = new(stream, new JsonWriterOptions { Indented = true, Encoder = Encoder });

        public ValueTask WriteHeaderAsync(DocumentDiffReportHeader header, CancellationToken cancellationToken)
        {
            _writer.WriteStartObject();
            _writer.WriteNumber("reportVersion", ReportVersion);
            _writer.WriteString("generator", "VibeTable");
            _writer.WriteString("contractVersion", DocumentDiffSession.CurrentContractVersion);
            _writer.WriteString("exportedAt", header.ExportedAt.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture));
            _writer.WriteString("workspaceId", header.WorkspaceId.ToString("D"));
            _writer.WriteNumber("sessionEpoch", header.SessionEpoch);
            _writer.WriteStartObject("document");
            _writer.WriteString("relativePath", header.RelativePath);
            _writer.WriteString("fileName", Path.GetFileName(header.RelativePath));
            _writer.WriteEndObject();
            _writer.WritePropertyName("session");
            JsonSerializer.Serialize(_writer, header.Session, JsonOptions);
            _writer.WriteStartArray("changes");
            return FlushAsync(cancellationToken);
        }

        public ValueTask WriteChangesAsync(
            IReadOnlyList<DocumentDiffChange> changes,
            CancellationToken cancellationToken)
        {
            foreach (DocumentDiffChange change in changes)
                JsonSerializer.Serialize(_writer, change, JsonOptions);
            return FlushAsync(cancellationToken);
        }

        public ValueTask WriteFooterAsync(DocumentDiffReportFooter footer, CancellationToken cancellationToken)
        {
            _writer.WriteEndArray();
            _writer.WriteStartObject("export");
            _writer.WriteNumber("pagesRead", footer.PagesRead);
            _writer.WriteNumber("changeCount", footer.ChangeCount);
            _writer.WriteBoolean("complete", footer.Complete);
            _writer.WriteBoolean("engineTruncated", footer.EngineTruncated);
            _writer.WriteBoolean("coverageLimited", footer.CoverageLimited);
            _writer.WriteEndObject();
            _writer.WriteEndObject();
            return FlushAsync(cancellationToken);
        }

        public void Dispose() => _writer.Dispose();

        private ValueTask FlushAsync(CancellationToken cancellationToken)
            => new(_writer.FlushAsync(cancellationToken));
    }
}
