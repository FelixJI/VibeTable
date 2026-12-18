using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows;

namespace VibeTable.PreviewHost;

internal readonly record struct PaneBounds(double Left, double Top, double Right, double Bottom)
{
    internal bool Valid => Left >= 0 && Top >= 0 && Right <= 1 && Bottom <= 1
        && Right > Left && Bottom > Top;
}

internal sealed record EmbeddedPreview(int Owner, long Parent, PaneBounds Bounds)
{
    internal const string EnvironmentKey = "VIBETABLE_PREVIEW_PANE";

    internal static int Start(Application app, PreviewHostArguments arguments, string configuration)
    {
        try
        {
            var pane = JsonSerializer.Deserialize<EmbeddedPreview>(configuration);
            if (pane == null || !pane.Bounds.Valid) return 2;
            var parent = (nint)pane.Parent;
            if (GetWindowThreadProcessId(parent, out uint owner) == 0 || owner != pane.Owner ||
                !GetClientRect(parent, out var rect)) return 2;
            int x = (int)Math.Ceiling(rect.Right * pane.Bounds.Left);
            int y = (int)Math.Ceiling(rect.Bottom * pane.Bounds.Top);
            int width = (int)(rect.Right * pane.Bounds.Right) - x;
            int height = (int)(rect.Bottom * pane.Bounds.Bottom) - y;
            if (width < 80 || height < 60) return 2;

            const int childClippingSiblingsAndChildren = 0x46000000;
            nint window = ShellPreviewHost.CreateWindowEx(0, "STATIC", string.Empty, childClippingSiblingsAndChildren,
                x, y, width, height, parent, 0, 0, 0);
            if (window == 0) return 4;
            var session = new ShellPreviewSession(arguments.FilePath, arguments.HandlerClsid);
            app.Exit += (_, _) =>
            {
                session.Dispose();
                ShellPreviewHost.DestroyWindow(window);
            };
            session.Start(window, width, height);
            const uint showWithoutActivation = 0x0040 | 0x0010;
            if (!SetWindowPos(window, 0, x, y, width, height, showWithoutActivation)) return 4;
            Console.Out.WriteLine("ready");
            Console.Out.Flush();
            // The parent owns the pipe. EOF also retires the pane after an unexpected parent exit.
            _ = Task.Run(() =>
            {
                try { Console.In.Read(); }
                finally { app.Dispatcher.BeginInvoke(new Action(() => app.Shutdown())); }
            });
            return 0;
        }
        catch (Exception error)
        {
            PreviewHostEntry.TraceStage(PreviewHostStage.PreviewWindowFailed, error);
            return 4;
        }
    }

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(nint hwnd, out uint processId);

    [DllImport("user32.dll")]
    private static extern bool GetClientRect(nint hwnd, out NativeRect rect);

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(nint hwnd, nint after, int x, int y, int width, int height, uint flags);
}
