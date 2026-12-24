using System.Diagnostics;
using System.Runtime.InteropServices;
using VibeTable.PreviewHost;

namespace VibeTable.Desktop.Services;

internal readonly record struct PaneBounds(double Left, double Top, double Right, double Bottom)
{
    internal bool Valid => Left >= 0 && Top >= 0 && Right <= 1 && Bottom <= 1
        && Right > Left && Bottom > Top;
}

// A helper may consume buffered pipe data after cancellation. Only this
// desktop-owned parent window can make a session visible to the user.
internal sealed class DocumentPreviewFrame(nint handle, Func<bool, bool> setVisible, Action destroy) : IDisposable
{
    internal nint Handle { get; } = handle;
    internal bool Show() => setVisible(true);
    internal void Hide()
    {
        if (!setVisible(false)) Trace.TraceWarning("Failed to hide the embedded preview frame.");
    }

    public void Dispose() => destroy();

    internal static DocumentPreviewFrame? Create(nint parent, PaneBounds bounds)
    {
        if (parent == 0 || !bounds.Valid || !GetClientRect(parent, out var rect)) return null;
        int x = (int)Math.Ceiling(rect.Right * bounds.Left);
        int y = (int)Math.Ceiling(rect.Bottom * bounds.Top);
        int width = (int)(rect.Right * bounds.Right) - x;
        int height = (int)(rect.Bottom * bounds.Bottom) - y;
        if (width < 80 || height < 60) return null;

        const int childClippingSiblingsAndChildren = 0x46000000;
        nint window = ShellPreviewHost.CreateWindowEx(0, "STATIC", string.Empty, childClippingSiblingsAndChildren,
            x, y, width, height, parent, 0, 0, 0);
        if (window == 0) return null;
        const uint noActivateOrMoveOrResize = 0x0010 | 0x0002 | 0x0001;
        const uint show = 0x0040;
        const uint hide = 0x0080;
        return new DocumentPreviewFrame(window,
            visible => SetWindowPos(window, 0, 0, 0, 0, 0, noActivateOrMoveOrResize | (visible ? show : hide)),
            () =>
            {
                if (!ShellPreviewHost.DestroyWindow(window))
                    Trace.TraceWarning("Failed to release the embedded preview frame.");
            });
    }

    [DllImport("user32.dll")]
    private static extern bool GetClientRect(nint hwnd, out NativeRect rect);

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(nint hwnd, nint after, int x, int y, int width, int height, uint flags);
}
