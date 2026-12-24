using System.IO;
using VibeTable.PreviewHost;

namespace VibeTable.PreviewHost.Tests;

[TestClass]
public sealed class EmbeddedPreviewTests
{
    [TestMethod]
    [DataRow("")]
    [DataRow("unexpected")]
    public void RetiredOrUnapprovedHostNeverShowsPreparedWindow(string command)
    {
        // The handler just completed DoPreview, but the parent has already closed the pipe.
        using var input = new StringReader(command);
        using var output = new StringWriter();
        var displayed = false;
        bool ready = EmbeddedPreview.TryShow(input, output, () => displayed = true);
        Assert.IsFalse(displayed);
        Assert.IsFalse(ready);
        Assert.AreEqual("prepared" + Environment.NewLine, output.ToString());
    }

    [TestMethod]
    [DataRow(true)]
    [DataRow(false)]
    public void ReadyRequiresApprovalAndSuccessfulNativeDisplay(bool available)
    {
        using var input = new StringReader("show" + Environment.NewLine);
        using var output = new StringWriter();
        bool ready = EmbeddedPreview.TryShow(input, output, () =>
        {
            Assert.AreEqual("prepared" + Environment.NewLine, output.ToString());
            return available;
        });
        Assert.AreEqual(available, ready);
        Assert.AreEqual("prepared" + Environment.NewLine + (available ? "ready" + Environment.NewLine : ""),
            output.ToString());
    }
}
