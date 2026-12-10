using System.Text;
using VibeTable.Workspace.Diff;

namespace VibeTable.Workspace.Tests;

[TestClass]
public sealed class DocumentDiffEngineTests
{
    [TestMethod]
    [DataRow(3_000)]
    [DataRow(10_000)]
    public async Task SparseEditsKeepAbsoluteOldLocationsAndContext(int length)
    {
        string[] before = Enumerable.Range(0, length).Select(i => $"原文 {i}").ToArray();
        int middle = length / 2;
        var after = before.ToList();
        after[middle] = "新值 𠀀😀";
        after.RemoveAt(length - 1);
        after.Insert(0, "新增");
        var outcome = await new DocumentDiffEngine().CompareAsync(
            Request("sparse.txt", string.Join('\n', before), string.Join('\n', after)), CancellationToken.None);

        Assert.AreEqual(DocumentDiffOutcomeKind.ChangedWithDetails, outcome.Kind);
        Assert.AreEqual(2, outcome.RemovedLines);
        Assert.AreEqual(2, outcome.AddedLines);
        var details = outcome.Details!;
        Assert.IsFalse(details.Coverage.Truncated);
        Assert.AreEqual(DocumentDiffCoverageStatus.Covered, details.Coverage.Areas.Single().Status);
        Assert.AreEqual(3, details.Changes.Count);
        AssertChange(details.Changes[0], DocumentDiffChangeKind.Insert, 0,
            null, "新增\n", null, "原文 0\n");
        AssertChange(details.Changes[1], DocumentDiffChangeKind.Replace, middle,
            before[middle] + "\n", "新值 𠀀😀\n", before[middle - 1] + "\n", before[middle + 1] + "\n");
        AssertChange(details.Changes[2], DocumentDiffChangeKind.Delete, length - 1,
            before[^1] + "\n", null, before[^2] + "\n", null);
    }

    [TestMethod]
    public async Task CroppedMatrixPreservesAbsoluteContextWhenManyAdjacentLinesChange()
    {
        var before = Enumerable.Range(0, 3_000).Select(i => $"line {i}").ToArray();
        var after = (string[])before.Clone();
        Array.Fill(after, "changed", 100, 70);
        var outcome = await new DocumentDiffEngine().CompareAsync(
            Request("matrix.txt", string.Join('\n', before), string.Join('\n', after)), CancellationToken.None);

        Assert.AreEqual(70, outcome.AddedLines);
        Assert.AreEqual(70, outcome.RemovedLines);
        AssertChange(outcome.Details!.Changes.Single(), DocumentDiffChangeKind.Replace, 100,
            string.Join('\n', before[100..170]) + "\n", string.Join('\n', after[100..170]) + "\n",
            "line 99\n", "line 170\n");
    }

    [TestMethod]
    public async Task ShortRepeatedLinesKeepOriginalLcsTieBreakAndBlankLineContext()
    {
        var request = Request("repeat.txt", "\na\nb\na\nend", "\nb\na\nb\nend");
        var outcome = await new DocumentDiffEngine().CompareAsync(request, CancellationToken.None);
        var changes = outcome.Details!.Changes;
        Assert.AreEqual(2, changes.Count);
        AssertChange(changes[0], DocumentDiffChangeKind.Delete, 1, "a\n", null, "\n", "b\n");
        AssertChange(changes[1], DocumentDiffChangeKind.Insert, 4, null, "b\n", "a\n", "end\n");
    }

    [TestMethod]
    public async Task LargeFilesWithOnlyBomAndNewlineDifferencesKeepByteChange()
    {
        var lines = Enumerable.Repeat("中文𠀀", 3_000);
        var request = Request("encoding.txt", "\uFEFF" + string.Join("\r\n", lines), string.Join('\n', lines));
        var outcome = await new DocumentDiffEngine().CompareAsync(request, CancellationToken.None);

        Assert.AreEqual(DocumentDiffOutcomeKind.Changed, outcome.Kind);
        Assert.IsNull(outcome.AddedLines);
        Assert.IsNull(outcome.RemovedLines);
        Assert.IsFalse(outcome.Details!.Coverage.Truncated);
        Assert.IsEmpty(outcome.Details.Changes);
    }

    [TestMethod]
    [DataRow("", "\n", DocumentDiffChangeKind.Insert)]
    [DataRow("\n", "", DocumentDiffChangeKind.Delete)]
    public async Task BlankLineAndEmptyInputRemainDistinct(string before, string after, DocumentDiffChangeKind kind)
    {
        var outcome = await new DocumentDiffEngine().CompareAsync(Request("empty.txt", before, after), CancellationToken.None);
        AssertChange(outcome.Details!.Changes.Single(), kind, 0,
            kind == DocumentDiffChangeKind.Delete ? "\n" : null,
            kind == DocumentDiffChangeKind.Insert ? "\n" : null, null, null);
    }

    [TestMethod]
    public async Task SparseEditsSurroundingRepeatedLinesPreserveExactPositions()
    {
        string repeated = string.Join('\n', Enumerable.Repeat("重复", 3_000));
        var request = Request("repeat.txt", "旧首\n" + repeated + "\n旧尾", "新首\n" + repeated + "\n新尾");
        var outcome = await new DocumentDiffEngine().CompareAsync(request, CancellationToken.None);
        Assert.AreEqual(2, outcome.AddedLines);
        Assert.AreEqual(2, outcome.RemovedLines);
        var changes = outcome.Details!.Changes;
        Assert.AreEqual(2, changes.Count);
        AssertChange(changes[0], DocumentDiffChangeKind.Replace, 0, "旧首\n", "新首\n", null, "重复\n");
        AssertChange(changes[1], DocumentDiffChangeKind.Replace, 3_001, "旧尾\n", "新尾\n", "重复\n", null);
    }

    [TestMethod]
    public async Task CancellationAfterDecodingLargeTextWinsOverBudgetFallback()
    {
        using var cancellation = new CancellationTokenSource();
        var oldText = string.Join('\n', Enumerable.Repeat("old", 3_000));
        var newBytes = Encoding.UTF8.GetBytes(string.Join('\n', Enumerable.Repeat("new", 3_000)));
        int opens = 0;
        var after = new DocumentContentSource("new.txt", "text/plain", newBytes.Length,
            _ => ValueTask.FromResult<Stream>(++opens == 1
                ? new MemoryStream(newBytes) : new CancelOnEndStream(newBytes, cancellation)));
        var request = new DocumentDiffRequest(Content("old.txt", oldText, "text/plain"), after);

        var outcome = await new DocumentDiffEngine().CompareAsync(request, cancellation.Token);
        Assert.AreEqual(DocumentDiffOutcomeKind.Failure, outcome.Kind);
        Assert.AreEqual(DocumentDiffFailureKind.Cancelled, outcome.Failure);
    }

    private sealed class CancelOnEndStream(byte[] bytes, CancellationTokenSource cancellation)
        : MemoryStream(bytes, writable: false)
    {
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken token = default)
        {
            int read = await base.ReadAsync(buffer, token);
            if (read == 0) cancellation.Cancel();
            return read;
        }
    }

    private static void AssertChange(DocumentDiffChange change, DocumentDiffChangeKind kind, int oldIndex,
        string? removed, string? added, string? previous, string? next)
    {
        Assert.AreEqual(kind, change.Kind);
        Assert.AreEqual(oldIndex, change.Location.ParagraphIndex);
        Assert.AreEqual(DocumentDiffConfidence.Exact, change.Confidence);
        AssertSnippet(change.Before, removed, DocumentDiffRichRunRole.Deleted);
        AssertSnippet(change.After, added, DocumentDiffRichRunRole.Inserted);

        void AssertSnippet(DocumentDiffRichSnippet? snippet, string? expected, DocumentDiffRichRunRole role)
        {
            if (expected is null)
            {
                Assert.IsNull(snippet);
                return;
            }
            Assert.IsNotNull(snippet);
            var runs = new List<DocumentDiffRichRun>();
            if (previous is not null) runs.Add(new(previous, DocumentDiffRichRunRole.Context));
            runs.Add(new(expected, role));
            if (next is not null) runs.Add(new(next, DocumentDiffRichRunRole.Context));
            CollectionAssert.AreEqual(runs.ToArray(), snippet.Runs.ToArray());
        }
    }

    [TestMethod]
    public async Task TextSnippetBudgetReportsExplicitTruncationAndPreservesUnicode()
    {
        var engine = new DocumentDiffEngine();
        var natural = await engine.CompareAsync(Request("natural.txt", "old", "自然省略号…"), CancellationToken.None);
        Assert.IsFalse(natural.Details!.Coverage.Truncated);
        var longText = await engine.CompareAsync(Request("long.txt", "old", new string('a', 2047) + "😀more"), CancellationToken.None);
        Assert.IsTrue(longText.Details!.Coverage.Truncated);
        Assert.AreEqual(new string('a', 2047) + "…", longText.Details.Changes[0].After!.Runs[0].Text);
    }

    [TestMethod]
    public async Task TextDetailsMatchIndependentBeforeAfterOracleAndRoundTrip()
    {
        var outcome = await new DocumentDiffEngine().CompareAsync(Request("sample.txt",
            "start\ndeleted\nanchor\nold\nend", "start\nanchor\nnew\nend\ninserted"), CancellationToken.None);
        Assert.IsNotNull(outcome.Details);
        CollectionAssert.AreEqual(new[] { DocumentDiffChangeKind.Delete, DocumentDiffChangeKind.Replace,
            DocumentDiffChangeKind.Insert }, outcome.Details.Changes.Select(change => change.Kind).ToArray());
        CollectionAssert.AreEqual(new string?[] { "deleted\n", "old\n", null },
            outcome.Details.Changes.Select(change => change.Before?.Runs.Single(run => run.Role != DocumentDiffRichRunRole.Context).Text).ToArray());
        CollectionAssert.AreEqual(new string?[] { null, "new\n", "inserted\n" },
            outcome.Details.Changes.Select(change => change.After?.Runs.Single(run => run.Role != DocumentDiffRichRunRole.Context).Text).ToArray());
        Assert.AreEqual("anchor\n", outcome.Details.Changes[1].Before!.Runs[0].Text);
        Assert.AreEqual(3, outcome.Details.Changes.Select(change => change.ChangeId).Distinct().Count());
        foreach (DocumentDiffChange change in outcome.Details.Changes)
        {
            string wire = System.Text.Json.JsonSerializer.Serialize(change);
            Assert.AreEqual(change.ChangeId,
                System.Text.Json.JsonSerializer.Deserialize<DocumentDiffChange>(wire)!.ChangeId);
        }
    }

    [TestMethod]
    public async Task CompareAsync_IdenticalBinaryContent_ReturnsIdentical()
    {
        IDocumentDiffEngine engine = new DocumentDiffEngine();
        var request = Request("sample.bin", "same bytes", "same bytes");

        var outcome = await engine.CompareAsync(request, CancellationToken.None);

        Assert.AreEqual(DocumentDiffOutcomeKind.Identical, outcome.Kind);
        Assert.IsNull(outcome.Failure);
    }

    [TestMethod]
    public async Task CompareAsync_TextLineAdded_ReturnsLineDetails()
    {
        IDocumentDiffEngine engine = new DocumentDiffEngine();
        var request = Request("sample.txt", "first\nsecond", "first\nsecond\nthird");

        var outcome = await engine.CompareAsync(request, CancellationToken.None);

        Assert.AreEqual(DocumentDiffOutcomeKind.ChangedWithDetails, outcome.Kind);
        Assert.AreEqual(1, outcome.AddedLines);
        Assert.AreEqual(0, outcome.RemovedLines);
    }

    [TestMethod]
    public async Task CompareAsync_TextLineRemoved_ReturnsLineDetails()
    {
        IDocumentDiffEngine engine = new DocumentDiffEngine();
        var request = Request("sample.txt", "first\nsecond", "first");

        var outcome = await engine.CompareAsync(request, CancellationToken.None);

        Assert.AreEqual(DocumentDiffOutcomeKind.ChangedWithDetails, outcome.Kind);
        Assert.AreEqual(0, outcome.AddedLines);
        Assert.AreEqual(1, outcome.RemovedLines);
    }

    [TestMethod]
    public async Task CompareAsync_TextMimeOnUnknownExtension_ReturnsLineDetails()
    {
        IDocumentDiffEngine engine = new DocumentDiffEngine();
        var request = Request("sample.bin", "first", "first\nsecond", "text/plain");

        var outcome = await engine.CompareAsync(request, CancellationToken.None);

        Assert.AreEqual(DocumentDiffOutcomeKind.ChangedWithDetails, outcome.Kind);
        Assert.AreEqual(1, outcome.AddedLines);
        Assert.AreEqual(0, outcome.RemovedLines);
    }

    [TestMethod]
    public async Task CompareAsync_ParameterizedTextMime_ReturnsLineDetails()
    {
        IDocumentDiffEngine engine = new DocumentDiffEngine();
        var request = Request(
            "sample.bin",
            "first",
            "first\nsecond",
            "text/plain; charset=utf-8");

        var outcome = await engine.CompareAsync(request, CancellationToken.None);

        Assert.AreEqual(DocumentDiffOutcomeKind.ChangedWithDetails, outcome.Kind);
        Assert.AreEqual(1, outcome.AddedLines);
        Assert.AreEqual(0, outcome.RemovedLines);
    }

    [TestMethod]
    public async Task CompareAsync_OnlyLineEncodingDiffers_ReturnsChangedWithoutZeroDetails()
    {
        IDocumentDiffEngine engine = new DocumentDiffEngine();
        var request = Request(
            "sample.txt",
            "first\r\nsecond\r\n",
            "first\nsecond\n");

        var outcome = await engine.CompareAsync(request, CancellationToken.None);

        Assert.AreEqual(DocumentDiffOutcomeKind.Changed, outcome.Kind);
        Assert.IsNull(outcome.AddedLines);
        Assert.IsNull(outcome.RemovedLines);
    }

    [TestMethod]
    public async Task CompareAsync_IncompatibleContentTypes_ReturnsUnsupportedFailure()
    {
        IDocumentDiffEngine engine = new DocumentDiffEngine();
        var request = new DocumentDiffRequest(
            Content("before.txt", "before", "text/plain"),
            Content("after.bin", "after", "application/octet-stream"));

        var outcome = await engine.CompareAsync(request, CancellationToken.None);

        Assert.AreEqual(DocumentDiffOutcomeKind.Failure, outcome.Kind);
        Assert.AreEqual(DocumentDiffFailureKind.Unsupported, outcome.Failure);
    }

    [TestMethod]
    public async Task CompareAsync_DifferentBinaryContent_ReturnsChangedWithoutDetails()
    {
        IDocumentDiffEngine engine = new DocumentDiffEngine();

        var outcome = await engine.CompareAsync(
            Request("sample.bin", "before", "after"),
            CancellationToken.None);

        Assert.AreEqual(DocumentDiffOutcomeKind.Changed, outcome.Kind);
        Assert.IsNull(outcome.AddedLines);
        Assert.IsNull(outcome.RemovedLines);
    }

    [TestMethod]
    public async Task CompareAsync_EqualStreamsWithDifferentReadChunks_ReturnsIdentical()
    {
        IDocumentDiffEngine engine = new DocumentDiffEngine();
        var bytes = Encoding.UTF8.GetBytes("same content split into different stream chunks");
        var request = new DocumentDiffRequest(
            new DocumentContentSource(
                "before.bin",
                "application/octet-stream",
                bytes.Length,
                _ => ValueTask.FromResult<Stream>(new ChunkedReadStream(bytes, 3))),
            new DocumentContentSource(
                "after.bin",
                "application/octet-stream",
                bytes.Length,
                _ => ValueTask.FromResult<Stream>(new ChunkedReadStream(bytes, 11))));

        var outcome = await engine.CompareAsync(request, CancellationToken.None);

        Assert.AreEqual(DocumentDiffOutcomeKind.Identical, outcome.Kind);
    }

    [TestMethod]
    public async Task CompareAsync_FullyDifferentFilesBeyondSearchBudgetReportLimitedCoverage()
    {
        IDocumentDiffEngine engine = new DocumentDiffEngine();
        var before = string.Join('\n', Enumerable.Range(0, 2001).Select(index => $"before-{index}"));
        var after = string.Join('\n', Enumerable.Range(0, 2001).Select(index => $"after-{index}"));

        var outcome = await engine.CompareAsync(
            Request("sample.txt", before, after),
            CancellationToken.None);

        AssertLimited(outcome);
    }

    [TestMethod]
    public async Task RepeatedLinesBeyondSearchBudgetReportLimitedCoverage()
    {
        string before = string.Join('\n', Enumerable.Repeat("A", 5_000).Concat(Enumerable.Repeat("B", 5_000)));
        string after = string.Join('\n', Enumerable.Repeat("B", 5_000).Concat(Enumerable.Repeat("A", 5_000)));
        var outcome = await new DocumentDiffEngine().CompareAsync(Request("repeat.txt", before, after), CancellationToken.None);
        AssertLimited(outcome);
    }

    [TestMethod]
    [DataRow(true)]
    [DataRow(false)]
    public async Task InputLineAndCharacterLimitsReportUnknownCounts(bool tooManyLines)
    {
        string overLimit = tooManyLines ? new string('\n', 20_001) : new string('a', 4 * 1024 * 1024 + 1);
        var outcome = await new DocumentDiffEngine().CompareAsync(Request("limit.txt", "old", overLimit), CancellationToken.None);
        AssertLimited(outcome);
    }

    private static void AssertLimited(DocumentDiffOutcome outcome)
    {
        Assert.AreEqual(DocumentDiffOutcomeKind.Changed, outcome.Kind);
        Assert.IsNull(outcome.RemovedLines);
        Assert.IsNull(outcome.AddedLines);
        var details = outcome.Details!;
        Assert.IsEmpty(details.Changes);
        Assert.IsTrue(details.Coverage.Truncated);
        Assert.AreEqual(new DocumentDiffCoverageEntry(DocumentDiffCoverageArea.VisibleText,
            DocumentDiffCoverageStatus.NotCovered), details.Coverage.Areas.Single());
        CollectionAssert.AreEquivalent(new[] { DocumentDiffWarning.PartialCoverage, DocumentDiffWarning.ResultTruncated },
            details.Warnings.ToArray());
    }

    [TestMethod]
    public async Task CompareAsync_InvalidUtf8Text_ReturnsInvalidContentFailure()
    {
        IDocumentDiffEngine engine = new DocumentDiffEngine();
        var request = new DocumentDiffRequest(
            Content("before.txt", [0xff], "text/plain"),
            Content("after.txt", [0xfe], "text/plain"));

        var outcome = await engine.CompareAsync(request, CancellationToken.None);

        Assert.AreEqual(DocumentDiffOutcomeKind.Failure, outcome.Kind);
        Assert.AreEqual(DocumentDiffFailureKind.InvalidContent, outcome.Failure);
    }

    [TestMethod]
    public async Task CompareAsync_SourceReadFails_ReturnsIoFailure()
    {
        IDocumentDiffEngine engine = new DocumentDiffEngine();
        var failing = new DocumentContentSource(
            "failing.bin",
            "application/octet-stream",
            null,
            _ => ValueTask.FromException<Stream>(new IOException()));
        var request = new DocumentDiffRequest(failing, failing);

        var outcome = await engine.CompareAsync(request, CancellationToken.None);

        Assert.AreEqual(DocumentDiffOutcomeKind.Failure, outcome.Kind);
        Assert.AreEqual(DocumentDiffFailureKind.Io, outcome.Failure);
    }

    [TestMethod]
    public async Task CompareAsync_CancelledRequest_ReturnsCancelledFailure()
    {
        IDocumentDiffEngine engine = new DocumentDiffEngine();
        using var cancellation = new CancellationTokenSource();
        cancellation.Cancel();

        var outcome = await engine.CompareAsync(
            Request("sample.bin", "before", "after"),
            cancellation.Token);

        Assert.AreEqual(DocumentDiffOutcomeKind.Failure, outcome.Kind);
        Assert.AreEqual(DocumentDiffFailureKind.Cancelled, outcome.Failure);
    }

    private static DocumentDiffRequest Request(
        string name,
        string before,
        string after,
        string? mimeType = null)
    {
        return new DocumentDiffRequest(
            Content(name, before, mimeType),
            Content(name, after, mimeType));
    }

    private static DocumentContentSource Content(
        string name,
        string content,
        string? mimeType)
    {
        return Content(name, Encoding.UTF8.GetBytes(content), mimeType);
    }

    private static DocumentContentSource Content(
        string name,
        byte[] bytes,
        string? mimeType)
    {
        return new DocumentContentSource(
            name,
            mimeType,
            bytes.Length,
            _ => ValueTask.FromResult<Stream>(new MemoryStream(bytes, writable: false)));
    }

    private sealed class ChunkedReadStream(byte[] bytes, int maxChunkSize)
        : MemoryStream(bytes, writable: false)
    {
        public override int Read(byte[] buffer, int offset, int count)
        {
            return base.Read(buffer, offset, Math.Min(count, maxChunkSize));
        }

        public override ValueTask<int> ReadAsync(
            Memory<byte> buffer,
            CancellationToken cancellationToken = default)
        {
            return base.ReadAsync(buffer[..Math.Min(buffer.Length, maxChunkSize)], cancellationToken);
        }
    }
}
