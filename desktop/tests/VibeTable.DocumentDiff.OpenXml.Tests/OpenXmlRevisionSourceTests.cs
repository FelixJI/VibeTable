using System.IO.Compression;
using VibeTable.Workspace.Diff;

namespace VibeTable.DocumentDiff.OpenXml.Tests;

[TestClass]
public sealed class OpenXmlRevisionSourceTests
{
    [TestMethod]
    [DataRow("docx", "word/header1.xml", "http://schemas.openxmlformats.org/wordprocessingml/2006/main")]
    [DataRow("pptx", "ppt/notesSlides/notesSlide1.xml", "http://schemas.openxmlformats.org/drawingml/2006/main")]
    public async Task SupplementaryTextContributesToRevisionLineCounts(string extension, string part, string ns)
    {
        DocumentContentSource Source(string text)
        {
            using var package = new MemoryStream();
            using (var archive = new ZipArchive(package, ZipArchiveMode.Create, leaveOpen: true))
            {
                using var writer = new StreamWriter(archive.CreateEntry(part).Open());
                writer.Write($"""<p xmlns="{ns}"><r><t>{text}</t></r></p>""");
            }
            byte[] bytes = package.ToArray();
            return new DocumentContentSource($"revision.{extension}", null, bytes.Length,
                _ => ValueTask.FromResult<Stream>(new MemoryStream(bytes, writable: false)));
        }

        var outcome = await new OpenXmlDocumentDiffEngine().CompareAsync(
            new(Source("draft"), Source("final")), CancellationToken.None);
        Assert.AreEqual(DocumentDiffOutcomeKind.ChangedWithDetails, outcome.Kind);
        Assert.AreEqual(1, outcome.AddedLines);
        Assert.AreEqual(1, outcome.RemovedLines);
    }

    [TestMethod]
    [DataRow(true)]
    [DataRow(false)]
    public async Task SourceUnavailableDuringVisibleTextReadReportsIoFailure(bool accessDenied)
    {
        // Binary comparison can read a revision that disappears when text
        // extraction reopens it. Distinguish that from corrupt document bytes.
        int opens = 0;
        var missing = new DocumentContentSource("before.docx", null, 1, _ =>
        {
            if (++opens == 1)
                return ValueTask.FromResult<Stream>(new MemoryStream([0]));
            return ValueTask.FromException<Stream>(accessDenied
                ? new UnauthorizedAccessException()
                : new FileNotFoundException());
        });
        var other = new DocumentContentSource("after.docx", null, 2, _ =>
            ValueTask.FromResult<Stream>(new MemoryStream([1, 2])));

        var outcome = await new OpenXmlDocumentDiffEngine().CompareAsync(new(missing, other), CancellationToken.None);
        Assert.AreEqual(2, opens);
        Assert.AreEqual(DocumentDiffOutcomeKind.Failure, outcome.Kind);
        Assert.AreEqual(DocumentDiffFailureKind.Io, outcome.Failure);
        Assert.IsNull(outcome.Details);
    }
}
