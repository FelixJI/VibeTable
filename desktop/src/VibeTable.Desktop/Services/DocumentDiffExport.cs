using System.Globalization;
using System.Text.Json.Serialization;
using VibeTable.Workspace.Diff;

namespace VibeTable.Desktop.Services;

/// <summary>
/// Renderer request to write one ready comparison session to a folder the
/// user picks natively. The renderer never names the target path.
/// </summary>
internal sealed record DocumentDiffExportRequest
{
    public DocumentDiffExportRequest(Guid sessionId, string format)
    {
        if (sessionId == Guid.Empty)
        {
            throw new ArgumentException("Export requires a session identity.", nameof(sessionId));
        }
        if (format is not "html" and not "json")
        {
            throw new ArgumentException("Export format must be html or json.", nameof(format));
        }
        SessionId = sessionId;
        Format = format;
    }

    [JsonPropertyName("sessionId")] public Guid SessionId { get; }
    [JsonPropertyName("format")] public string Format { get; }
}

/// <summary>
/// Correlated reply for <c>document.diffExportRequested</c>. Failures that
/// mean the session is no longer current are reported through
/// <c>operation.failed</c> by the controller so a retired session can never
/// look like a successful export.
/// </summary>
public sealed record DocumentDiffExportResult
{
    private DocumentDiffExportResult(
        Guid sessionId,
        string format,
        string outcome,
        string? fileName,
        int? pagesRead,
        int? changeCount,
        string? failure)
    {
        SessionId = sessionId;
        Format = format;
        Outcome = outcome;
        FileName = fileName;
        PagesRead = pagesRead;
        ChangeCount = changeCount;
        Failure = failure;
    }

    [JsonPropertyName("sessionId")] public Guid SessionId { get; }
    [JsonPropertyName("format")] public string Format { get; }

    /// <summary><c>saved</c>, <c>cancelled</c> (the user closed the picker), or <c>failed</c>.</summary>
    [JsonPropertyName("outcome")] public string Outcome { get; }

    [JsonPropertyName("fileName")] public string? FileName { get; }
    [JsonPropertyName("pagesRead")] public int? PagesRead { get; }
    [JsonPropertyName("changeCount")] public int? ChangeCount { get; }

    /// <summary><c>sessionExpired</c>, <c>stale</c>, <c>cancelled</c>, or <c>timeout</c>; null otherwise.</summary>
    [JsonPropertyName("failure")] public string? Failure { get; }

    public static DocumentDiffExportResult Saved(
        Guid sessionId,
        string format,
        string fileName,
        int pagesRead,
        int changeCount)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(fileName);
        if (pagesRead < 1 || changeCount < 0)
        {
            throw new ArgumentOutOfRangeException(nameof(pagesRead));
        }
        return new DocumentDiffExportResult(sessionId, format, "saved", fileName, pagesRead, changeCount, null);
    }

    public static DocumentDiffExportResult Cancelled(Guid sessionId, string format)
        => new(sessionId, format, "cancelled", null, null, null, null);

    public static DocumentDiffExportResult Failed(Guid sessionId, string format, string failure)
        => failure is "sessionExpired" or "stale" or "cancelled" or "timeout"
            ? new(sessionId, format, "failed", null, null, null, failure)
            : throw new ArgumentOutOfRangeException(nameof(failure));
}

/// <summary>
/// Everything a report needs before its first change: the workspace, epoch,
/// both revisions, and the engine that produced the session, exactly as the
/// renderer received them.
/// </summary>
internal sealed record DocumentDiffReportHeader(
    Guid WorkspaceId,
    ulong SessionEpoch,
    string RelativePath,
    DocumentDiffSession Session,
    DateTimeOffset ExportedAt);

/// <summary>
/// Pagination bookkeeping, kept separate from the engine's own coverage and
/// truncation so a complete read of a truncated result is still visible as
/// truncated.
/// </summary>
internal sealed record DocumentDiffReportFooter(
    int PagesRead,
    int ChangeCount,
    bool Complete,
    bool EngineTruncated,
    bool CoverageLimited);

/// <summary>
/// Streaming report target. The coordinator drives it page by page so the
/// host never holds every change in memory, and a sink can only be committed
/// after <see cref="WriteFooterAsync"/> returns.
/// </summary>
internal interface IDocumentDiffReportSink : IDisposable
{
    ValueTask WriteHeaderAsync(DocumentDiffReportHeader header, CancellationToken cancellationToken);

    ValueTask WriteChangesAsync(
        IReadOnlyList<DocumentDiffChange> changes,
        CancellationToken cancellationToken);

    ValueTask WriteFooterAsync(DocumentDiffReportFooter footer, CancellationToken cancellationToken);
}

/// <summary>Human-readable labels for the HTML report.</summary>
internal static class DocumentDiffReportLabels
{
    public static string Kind(DocumentDiffChangeKind kind) => kind switch
    {
        DocumentDiffChangeKind.Insert => "插入",
        DocumentDiffChangeKind.Delete => "删除",
        DocumentDiffChangeKind.Replace => "替换",
        DocumentDiffChangeKind.Move => "移动",
        DocumentDiffChangeKind.Format => "格式",
        DocumentDiffChangeKind.Table => "表格结构",
        DocumentDiffChangeKind.Comment => "注释",
        DocumentDiffChangeKind.Other => "其他变化",
        _ => kind.ToString(),
    };

    public static string Part(DocumentDiffPart part) => part switch
    {
        DocumentDiffPart.Body => "正文",
        DocumentDiffPart.Header => "页眉",
        DocumentDiffPart.Footer => "页脚",
        DocumentDiffPart.Footnote => "脚注",
        DocumentDiffPart.Endnote => "尾注",
        DocumentDiffPart.TextBox => "文本框",
        DocumentDiffPart.Worksheet => "工作表",
        _ => part.ToString(),
    };

    public static string Area(DocumentDiffCoverageArea area) => area switch
    {
        DocumentDiffCoverageArea.VisibleText => "可见文本",
        DocumentDiffCoverageArea.Structure => "文档结构",
        DocumentDiffCoverageArea.Formatting => "格式",
        DocumentDiffCoverageArea.Tables => "表格",
        DocumentDiffCoverageArea.HeadersFooters => "页眉页脚",
        DocumentDiffCoverageArea.Notes => "脚注尾注",
        DocumentDiffCoverageArea.TextBoxes => "文本框",
        DocumentDiffCoverageArea.Comments => "批注",
        DocumentDiffCoverageArea.Images => "图片",
        DocumentDiffCoverageArea.Fields => "域",
        DocumentDiffCoverageArea.Pagination => "分页",
        DocumentDiffCoverageArea.WorksheetValues => "单元格值",
        DocumentDiffCoverageArea.WorksheetFormulas => "公式",
        DocumentDiffCoverageArea.WorksheetStyles => "工作表样式",
        DocumentDiffCoverageArea.WorksheetMerges => "合并单元格",
        DocumentDiffCoverageArea.WorksheetVisibility => "工作表可见性",
        _ => area.ToString(),
    };

    public static string Status(DocumentDiffCoverageStatus status) => status switch
    {
        DocumentDiffCoverageStatus.Covered => "已覆盖",
        DocumentDiffCoverageStatus.Partial => "部分覆盖",
        DocumentDiffCoverageStatus.NotCovered => "未覆盖",
        _ => status.ToString(),
    };

    /// <summary>Wire name of a location part, matching the V2 contract spelling.</summary>
    public static string PartCode(DocumentDiffPart part) => part switch
    {
        DocumentDiffPart.Body => "body",
        DocumentDiffPart.Header => "header",
        DocumentDiffPart.Footer => "footer",
        DocumentDiffPart.Footnote => "footnote",
        DocumentDiffPart.Endnote => "endnote",
        DocumentDiffPart.TextBox => "textBox",
        DocumentDiffPart.Worksheet => "worksheet",
        _ => part.ToString(),
    };

    public static string StatusClass(DocumentDiffCoverageStatus status) => status switch
    {
        DocumentDiffCoverageStatus.Covered => "covered",
        DocumentDiffCoverageStatus.Partial => "partial",
        _ => "not-covered",
    };

    public static string Warning(DocumentDiffWarning warning) => warning switch
    {
        DocumentDiffWarning.ResultTruncated => "比较引擎已截断结果，本报告包含会话保留的变化。",
        DocumentDiffWarning.PartialCoverage => "仅部分内容被覆盖；未覆盖区域不参与比较，本报告不能证明两个版本完全相同。",
        DocumentDiffWarning.ExistingRevisionsNormalized => "已有修订已在比较副本中接受后比较；原文件与历史修订未改变。",
        DocumentDiffWarning.CachedValuesNotRecalculated => "公式未重新计算；显示的是文件中保存的缓存值。",
        _ => warning.ToString(),
    };

    public static string Confidence(DocumentDiffConfidence confidence) => confidence switch
    {
        DocumentDiffConfidence.Exact => "精确",
        DocumentDiffConfidence.Normalized => "已归一化",
        DocumentDiffConfidence.Heuristic => "启发式",
        _ => confidence.ToString(),
    };

    public static string Provider(DocumentDiffSession session)
        => $"{session.Format} · {session.Provider} · {session.Fidelity}";

    public static string Summary(DocumentDiffSummary summary)
        => string.Format(
            CultureInfo.InvariantCulture,
            "共 {0} 处变化：插入 {1}、删除 {2}、替换 {3}、移动 {4}、格式 {5}、表格结构 {6}、注释 {7}、其他 {8}（原始修订 {9}）。",
            summary.TotalChangeGroups, summary.Insertions, summary.Deletions, summary.Replacements,
            summary.Moves, summary.FormattingChanges, summary.TableChanges, summary.CommentChanges,
            summary.OtherChanges, summary.RawRevisionCount);

    /// <summary>Readable location: part, one-based indexes, then sheet/heading names.</summary>
    public static string Location(DocumentDiffLocation location)
    {
        var pieces = new List<string> { Part(location.Part) };
        if (location.SectionIndex is not null) pieces.Add($"第 {location.SectionIndex + 1} 节");
        if (location.ParagraphIndex is not null) pieces.Add($"段落 {location.ParagraphIndex + 1}");
        if (location.TableIndex is not null) pieces.Add($"表格 {location.TableIndex + 1}");
        if (location.RowIndex is not null) pieces.Add($"行 {location.RowIndex + 1}");
        if (location.ColumnIndex is not null) pieces.Add($"列 {location.ColumnIndex + 1}");
        if (location.SheetName is not null) pieces.Add(location.SheetName);
        if (location.CellAddress is not null) pieces.Add(location.CellAddress);
        if (location.NearestHeading is not null) pieces.Add(location.NearestHeading);
        return string.Join(" · ", pieces);
    }

    /// <summary>Raw zero-based coordinates in attribute order; the canonical form for tooling.</summary>
    public static string RawLocation(DocumentDiffLocation location)
    {
        var parts = new List<string> { $"part={PartCode(location.Part)}" };
        foreach ((string Name, int? Value) in new[]
        {
            ("sectionIndex", location.SectionIndex),
            ("paragraphIndex", location.ParagraphIndex),
            ("tableIndex", location.TableIndex),
            ("rowIndex", location.RowIndex),
            ("columnIndex", location.ColumnIndex),
        })
        {
            if (Value is not null) parts.Add($"{Name}={Value}");
        }
        foreach ((string Name, string? Value) in new[]
        {
            ("nearestHeading", location.NearestHeading),
            ("sheetName", location.SheetName),
            ("cellAddress", location.CellAddress),
        })
        {
            if (Value is not null) parts.Add($"{Name}={Value}");
        }
        return string.Join(" ", parts);
    }

    public static string Style(DocumentDiffRichRun run)
    {
        var styles = new List<string>();
        if (run.Bold is bool bold) styles.Add(bold ? "粗体" : "非粗体");
        if (run.Italic is bool italic) styles.Add(italic ? "斜体" : "非斜体");
        if (run.Underline is bool underline) styles.Add(underline ? "下划线" : "无下划线");
        if (run.Strike is bool strike) styles.Add(strike ? "删除线" : "无删除线");
        if (run.FontSizePt is double size) styles.Add(size.ToString(CultureInfo.InvariantCulture) + "pt");
        if (run.FontFamily is not null) styles.Add("字体 " + run.FontFamily);
        if (run.Foreground is not null) styles.Add("前景 " + run.Foreground);
        if (run.Background is not null) styles.Add("背景 " + run.Background);
        if (run.StyleName is not null) styles.Add("样式 " + run.StyleName);
        return string.Join(" · ", styles);
    }
}
