using System.Buffers;
using System.Text;

namespace VibeTable.Workspace.Diff;

public enum DocumentDiffOutcomeKind
{
    Identical,
    Changed,
    ChangedWithDetails,
    Failure,
}

public enum DocumentDiffFailureKind
{
    Unsupported,
    InvalidContent,
    Io,
    Cancelled,
}

public sealed record DocumentDiffOutcome
{
    private DocumentDiffOutcome(
        DocumentDiffOutcomeKind kind,
        int? addedLines = null,
        int? removedLines = null,
        DocumentDiffFailureKind? failure = null)
    {
        Kind = kind;
        AddedLines = addedLines;
        RemovedLines = removedLines;
        Failure = failure;
    }

    public DocumentDiffOutcomeKind Kind { get; }

    public int? AddedLines { get; }

    public int? RemovedLines { get; }

    public DocumentDiffFailureKind? Failure { get; }

    public DocumentDiffDetails? Details { get; init; }

    public static DocumentDiffOutcome Identical { get; } = new(DocumentDiffOutcomeKind.Identical);

    public static DocumentDiffOutcome Changed { get; } = new(DocumentDiffOutcomeKind.Changed);

    public static DocumentDiffOutcome ChangedWithDetails(int addedLines, int removedLines)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(addedLines);
        ArgumentOutOfRangeException.ThrowIfNegative(removedLines);
        return new DocumentDiffOutcome(
            DocumentDiffOutcomeKind.ChangedWithDetails,
            addedLines,
            removedLines);
    }

    public static DocumentDiffOutcome Failed(DocumentDiffFailureKind failure)
    {
        return new DocumentDiffOutcome(DocumentDiffOutcomeKind.Failure, failure: failure);
    }
}

public delegate ValueTask<Stream> DocumentContentStreamFactory(
    CancellationToken cancellationToken);

public sealed class DocumentContentSource
{
    public DocumentContentSource(
        string name,
        string? mimeType,
        long? length,
        DocumentContentStreamFactory openReadAsync)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(name);
        if (length is < 0)
        {
            throw new ArgumentOutOfRangeException(nameof(length));
        }

        Name = name;
        MimeType = mimeType;
        Length = length;
        OpenReadAsync = openReadAsync ?? throw new ArgumentNullException(nameof(openReadAsync));
    }

    public string Name { get; }

    public string? MimeType { get; }

    public long? Length { get; }

    public DocumentContentStreamFactory OpenReadAsync { get; }
}

public sealed record DocumentDiffRequest(
    DocumentContentSource Before,
    DocumentContentSource After)
{
    // Shallow Office projections retain the matrix-only line comparison contract.
    public bool IsExtractedText { get; init; }
}

/// <summary>Provider output consumed by the shared revision-session lifecycle.</summary>
public sealed record DocumentDiffDetails(
    DocumentDiffFormat Format,
    IReadOnlyList<DocumentDiffChange> Changes,
    DocumentDiffCoverage Coverage)
{
    public DocumentDiffSummary? Summary { get; init; }
    public IReadOnlyList<DocumentDiffWarning> Warnings { get; init; } = [];
}

public interface IDocumentDiffEngine
{
    Task<DocumentDiffOutcome> CompareAsync(
        DocumentDiffRequest request,
        CancellationToken cancellationToken);
}

public sealed class DocumentDiffEngine : IDocumentDiffEngine
{
    private const int BufferSize = 64 * 1024;
    private const int MaxTextCharacters = 4 * 1024 * 1024;
    private const int MaxTextLines = 20_000;

    private static readonly UTF8Encoding StrictUtf8 = new(
        encoderShouldEmitUTF8Identifier: false,
        throwOnInvalidBytes: true);

    private static readonly HashSet<string> TextExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".csv", ".html", ".json", ".log", ".md", ".txt", ".xml", ".yaml", ".yml",
    };

    private static readonly HashSet<string> TextMimeTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        "application/json", "text/csv", "text/html", "text/markdown", "text/plain",
    };

    public async Task<DocumentDiffOutcome> CompareAsync(
        DocumentDiffRequest request,
        CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(request);

        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            var beforeIsText = IsText(request.Before);
            var afterIsText = IsText(request.After);
            if (beforeIsText != afterIsText)
            {
                return DocumentDiffOutcome.Failed(DocumentDiffFailureKind.Unsupported);
            }

            await using var before = await request.Before.OpenReadAsync(cancellationToken)
                .ConfigureAwait(false);
            await using var after = await request.After.OpenReadAsync(cancellationToken)
                .ConfigureAwait(false);
            var identical = await StreamsEqualAsync(before, after, cancellationToken)
                .ConfigureAwait(false);
            if (identical)
            {
                return DocumentDiffOutcome.Identical;
            }

            if (!beforeIsText)
            {
                return DocumentDiffOutcome.Changed;
            }

            return await CompareTextAsync(request, cancellationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            return DocumentDiffOutcome.Failed(DocumentDiffFailureKind.Cancelled);
        }
        catch (IOException)
        {
            return DocumentDiffOutcome.Failed(DocumentDiffFailureKind.Io);
        }
        catch (UnauthorizedAccessException)
        {
            return DocumentDiffOutcome.Failed(DocumentDiffFailureKind.Io);
        }
        catch (DecoderFallbackException)
        {
            return DocumentDiffOutcome.Failed(DocumentDiffFailureKind.InvalidContent);
        }
    }

    public static bool IsText(DocumentContentSource source)
    {
        if (!string.IsNullOrWhiteSpace(source.MimeType))
        {
            var separator = source.MimeType.IndexOf(';');
            var mediaType = (separator < 0
                    ? source.MimeType
                    : source.MimeType[..separator])
                .Trim();
            return TextMimeTypes.Contains(mediaType);
        }

        return TextExtensions.Contains(Path.GetExtension(source.Name));
    }

    private static async Task<DocumentDiffOutcome> CompareTextAsync(
        DocumentDiffRequest request,
        CancellationToken cancellationToken)
    {
        await using var beforeStream = await request.Before.OpenReadAsync(cancellationToken)
            .ConfigureAwait(false);
        await using var afterStream = await request.After.OpenReadAsync(cancellationToken)
            .ConfigureAwait(false);
        var beforeLines = await ReadLinesAsync(beforeStream, cancellationToken).ConfigureAwait(false);
        var afterLines = await ReadLinesAsync(afterStream, cancellationToken).ConfigureAwait(false);
        cancellationToken.ThrowIfCancellationRequested();
        if (beforeLines is null || afterLines is null) return LimitedTextComparison();

        var edits = TextLineAlignment.Compare(beforeLines, afterLines, request.IsExtractedText, cancellationToken);
        cancellationToken.ThrowIfCancellationRequested();
        if (edits is null) return LimitedTextComparison();

        var changes = new List<DocumentDiffChange>(edits.Count);
        int addedLines = 0, removedLines = 0;
        bool truncated = false;
        foreach (var edit in edits)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var removed = beforeLines.GetRange(edit.OldStart, edit.OldEnd - edit.OldStart);
            var added = afterLines.GetRange(edit.NewStart, edit.NewEnd - edit.NewStart);
            removedLines += removed.Count;
            addedLines += added.Count;
            string? previous = edit.OldStart > 0 ? beforeLines[edit.OldStart - 1] : null;
            string? next = edit.OldEnd < beforeLines.Count ? beforeLines[edit.OldEnd] : null;
            changes.Add(new DocumentDiffChange(Guid.NewGuid(),
                removed.Count == 0 ? DocumentDiffChangeKind.Insert
                    : added.Count == 0 ? DocumentDiffChangeKind.Delete : DocumentDiffChangeKind.Replace,
                new DocumentDiffLocation(DocumentDiffPart.Body, paragraphIndex: edit.OldStart),
                Snippet(removed, DocumentDiffRichRunRole.Deleted, previous, next, ref truncated),
                Snippet(added, DocumentDiffRichRunRole.Inserted, previous, next, ref truncated),
                DocumentDiffConfidence.Exact)
            {
                SourceContext = new(DocumentDiffSourceKind.Lines, Anchor(edit.OldStart, removed.Count),
                    Anchor(edit.NewStart, added.Count)),
            });
        }

        var outcome = changes.Count == 0
            ? DocumentDiffOutcome.Changed
            : DocumentDiffOutcome.ChangedWithDetails(addedLines, removedLines);
        return outcome with { Details = new DocumentDiffDetails(
            DocumentDiffFormat.Text, changes.ToArray(), new DocumentDiffCoverage(
                [new(DocumentDiffCoverageArea.VisibleText, DocumentDiffCoverageStatus.Covered)],
                truncated)) };
    }

    private static DocumentDiffSourceAnchor? Anchor(int start, int count) => count == 0 ? null
        : new(new DocumentDiffLocation(DocumentDiffPart.Body, paragraphIndex: start), count);

    public static async Task<(string? Text, bool BudgetExceeded)> ReadChangedLinesAsync(DocumentContentSource source,
        DocumentDiffSourceAnchor anchor, CancellationToken cancellationToken)
    {
        if (anchor.Location.Part != DocumentDiffPart.Body || anchor.Location.ParagraphIndex is not int start ||
            anchor.LineCount <= 0) return (null, false);
        await using var stream = await source.OpenReadAsync(cancellationToken).ConfigureAwait(false);
        var separators = new List<string>();
        var lines = await ReadLinesAsync(stream, cancellationToken, separators).ConfigureAwait(false);
        if (lines is null) return (null, true);
        if (start > lines.Count - anchor.LineCount) return (null, false);
        var text = new StringBuilder(lines[start]);
        for (int offset = 1; offset < anchor.LineCount; offset++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            text.Append(separators[start + offset - 1]).Append(lines[start + offset]);
        }
        return (text.ToString(), false);
    }

    private static DocumentDiffOutcome LimitedTextComparison()
    {
        return DocumentDiffOutcome.Changed with
        {
            Details = new DocumentDiffDetails(DocumentDiffFormat.Text, [],
                new DocumentDiffCoverage(
                    [new(DocumentDiffCoverageArea.VisibleText, DocumentDiffCoverageStatus.NotCovered)], true))
            {
                Warnings = [DocumentDiffWarning.PartialCoverage, DocumentDiffWarning.ResultTruncated],
            },
        };
    }

    private static async Task<List<string>?> ReadLinesAsync(
        Stream stream,
        CancellationToken cancellationToken,
        List<string>? separators = null)
    {
        using var reader = new StreamReader(
            stream,
            StrictUtf8,
            detectEncodingFromByteOrderMarks: true,
            bufferSize: 4096,
            leaveOpen: true);
        var lines = new List<string>();
        var currentLine = new StringBuilder();
        var characters = 0L;
        var previousWasCarriageReturn = false;
        var buffer = ArrayPool<char>.Shared.Rent(4096);
        try
        {
            while (true)
            {
                cancellationToken.ThrowIfCancellationRequested();
                var read = await reader.ReadAsync(
                    buffer.AsMemory(0, buffer.Length),
                    cancellationToken).ConfigureAwait(false);
                if (read == 0)
                {
                    break;
                }

                for (var index = 0; index < read; index++)
                {
                    if ((index & 255) == 0)
                    {
                        cancellationToken.ThrowIfCancellationRequested();
                    }

                    var character = buffer[index];
                    characters++;
                    if (characters > MaxTextCharacters)
                    {
                        return null;
                    }

                    if (character == '\n')
                    {
                        if (previousWasCarriageReturn)
                        {
                            previousWasCarriageReturn = false;
                            if (separators is not null) separators[^1] = "\r\n";
                            continue;
                        }

                        if (!TryAddLine(lines, currentLine))
                        {
                            return null;
                        }
                        separators?.Add("\n");

                        continue;
                    }

                    if (character == '\r')
                    {
                        if (!TryAddLine(lines, currentLine))
                        {
                            return null;
                        }

                        separators?.Add("\r");
                        previousWasCarriageReturn = true;
                        continue;
                    }

                    previousWasCarriageReturn = false;
                    currentLine.Append(character);
                }
            }

            if (currentLine.Length > 0 && !TryAddLine(lines, currentLine))
            {
                return null;
            }

            return lines;
        }
        finally
        {
            ArrayPool<char>.Shared.Return(buffer);
        }
    }

    private static bool TryAddLine(List<string> lines, StringBuilder currentLine)
    {
        if (lines.Count == MaxTextLines)
        {
            return false;
        }

        lines.Add(currentLine.ToString());
        currentLine.Clear();
        return true;
    }

    private static DocumentDiffRichSnippet? Snippet(List<string> lines, DocumentDiffRichRunRole role,
        string? previous, string? next, ref bool truncated)
    {
        if (lines.Count == 0) return null;
        string text = string.Join("\n", lines) + "\n";
        if (text.Length > 2048)
        {
            truncated = true;
            int end = char.IsHighSurrogate(text[2047]) ? 2047 : 2048;
            text = text[..end] + "…";
        }
        var runs = new List<DocumentDiffRichRun>();
        for (int position = 0; position < 3; position++)
        {
            if (position == 1)
            {
                runs.Add(new DocumentDiffRichRun(text, role));
                continue;
            }
            string? context = position == 0 ? previous : next;
            if (context is null) continue;
            string content = context;
            if (content.Length > 256)
            {
                truncated = true;
                content = content[..(char.IsHighSurrogate(content[255]) ? 255 : 256)] + "…";
            }
            var run = new DocumentDiffRichRun(content + "\n", DocumentDiffRichRunRole.Context);
            runs.Add(run);
        }
        return new(runs);
    }

    private static async Task<bool> StreamsEqualAsync(
        Stream before,
        Stream after,
        CancellationToken cancellationToken)
    {
        var beforeBuffer = ArrayPool<byte>.Shared.Rent(BufferSize);
        var afterBuffer = ArrayPool<byte>.Shared.Rent(BufferSize);
        try
        {
            while (true)
            {
                cancellationToken.ThrowIfCancellationRequested();
                var beforeRead = await FillBufferAsync(before, beforeBuffer, cancellationToken)
                    .ConfigureAwait(false);
                var afterRead = await FillBufferAsync(after, afterBuffer, cancellationToken)
                    .ConfigureAwait(false);
                if (beforeRead != afterRead)
                {
                    return false;
                }

                if (beforeRead == 0)
                {
                    return true;
                }

                if (!beforeBuffer.AsSpan(0, beforeRead).SequenceEqual(afterBuffer.AsSpan(0, afterRead)))
                {
                    return false;
                }
            }
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(beforeBuffer);
            ArrayPool<byte>.Shared.Return(afterBuffer);
        }
    }

    private static async Task<int> FillBufferAsync(
        Stream stream,
        byte[] buffer,
        CancellationToken cancellationToken)
    {
        var totalRead = 0;
        while (totalRead < buffer.Length)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var read = await stream.ReadAsync(
                buffer.AsMemory(totalRead, buffer.Length - totalRead),
                cancellationToken).ConfigureAwait(false);
            if (read == 0)
            {
                break;
            }

            totalRead += read;
        }

        return totalRead;
    }
}
