using System.IO;
using System.Runtime.InteropServices;
using VibeTable.Desktop.Services;
using VibeTable.PreviewHost;

namespace VibeTable.PreviewHost.Tests;

[TestClass]
public sealed class EmbeddedPreviewTests
{
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(nint window);

    [STATestMethod]
    public void LateNativeChildRemainsHiddenWhenAnotherFrameIsVisible()
    {
        // A visible off-screen owner lets Windows evaluate the actual ancestor
        // styles without activating a test window on the user's desktop.
        const int toolWithoutActivation = 0x00000080 | 0x08000000;
        const int visiblePopup = unchecked((int)0x90000000);
        const int visibleChild = 0x50000000;
        nint root = ShellPreviewHost.CreateWindowEx(toolWithoutActivation, "STATIC", "", visiblePopup,
            -30000, -30000, 480, 320, 0, 0, 0, 0);
        Assert.AreNotEqual(0, root);
        try
        {
            var bounds = new PaneBounds(0.1, 0.1, 0.9, 0.9);
            using var old = DocumentPreviewFrame.Create(root, bounds);
            using var current = DocumentPreviewFrame.Create(root, bounds);
            Assert.IsNotNull(old);
            Assert.IsNotNull(current);
            Assert.IsFalse(IsWindowVisible(old.Handle));
            old.Hide();
            Assert.IsTrue(current.Show());
            // The old child receives a permit queued before its parent was retired.
            using var commands = new StringReader("show" + Environment.NewLine);
            nint lateChild = 0;
            Assert.IsTrue(EmbeddedPreview.TryShow(commands, TextWriter.Null, () =>
            {
                lateChild = ShellPreviewHost.CreateWindowEx(0, "STATIC", "", visibleChild,
                    0, 0, 100, 90, old.Handle, 0, 0, 0);
                return lateChild != 0;
            }));
            Assert.IsFalse(IsWindowVisible(lateChild));
            Assert.IsTrue(IsWindowVisible(current.Handle));
            current.Hide();
            Assert.IsFalse(IsWindowVisible(current.Handle));
        }
        finally
        {
            ShellPreviewHost.DestroyWindow(root);
        }
    }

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
