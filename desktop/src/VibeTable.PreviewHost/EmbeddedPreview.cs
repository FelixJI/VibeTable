using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows;

namespace VibeTable.PreviewHost;

internal sealed record EmbeddedPreview(int Owner, long Parent)
{
    internal const string EnvironmentKey = "VIBETABLE_PREVIEW_PANE";

    internal static int Start(Application app, PreviewHostArguments arguments, string configuration)
    {
        try
        {
            var pane = JsonSerializer.Deserialize<EmbeddedPreview>(configuration);
            if (pane == null) return 2;
            var parent = (nint)pane.Parent;
            if (GetWindowThreadProcessId(parent, out uint owner) == 0 || owner != pane.Owner ||
                !GetClientRect(parent, out var rect)) return 2;
            int width = rect.Right;
            int height = rect.Bottom;
            if (width < 80 || height < 60) return 2;

            const int childClippingSiblingsAndChildren = 0x46000000;
            nint window = ShellPreviewHost.CreateWindowEx(0, "STATIC", string.Empty, childClippingSiblingsAndChildren,
                0, 0, width, height, parent, 0, 0, 0);
            if (window == 0) return 4;
            var session = new ShellPreviewSession(arguments.FilePath, arguments.HandlerClsid);
            app.Exit += (_, _) =>
            {
                session.Dispose();
                ShellPreviewHost.DestroyWindow(window);
            };
            session.Start(window, width, height);
            const uint showWithoutActivation = 0x0040 | 0x0010;
            if (!TryShow(Console.In, Console.Out,
                () => SetWindowPos(window, 0, 0, 0, width, height, showWithoutActivation))) return 4;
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

    internal static bool TryShow(TextReader input, TextWriter output, Func<bool> show)
    {
        // DoPreview can finish after the parent dismissed this hidden window.
        // EOF, a failed grant, or a different protocol must never reveal it.
        output.WriteLine("prepared");
        output.Flush();
        if (input.ReadLine() != "show" || !show()) return false;
        output.WriteLine("ready");
        output.Flush();
        return true;
    }

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(nint hwnd, out uint processId);

    [DllImport("user32.dll")]
    private static extern bool GetClientRect(nint hwnd, out NativeRect rect);

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(nint hwnd, nint after, int x, int y, int width, int height, uint flags);
}
