using System;
using System.Windows.Forms;

namespace VibeTable.Desktop;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        // Select the process DPI context before WPF or WebView2 creates its first HWND.
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        App.Main();
    }
}
