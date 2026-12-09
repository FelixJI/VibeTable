using System.Diagnostics;
using System.Runtime.InteropServices;

namespace VibeTable.Desktop.Services;

public interface ILocalDocumentActions
{
    void Open(string fullPath);
    void Reveal(string fullPath);
    void OpenWith(string fullPath);
}

/// <summary>Windows shell actions used only after capability and path checks.</summary>
public sealed class WindowsLocalDocumentActions : ILocalDocumentActions
{
    public void Open(string fullPath)
    {
        Process.Start(new ProcessStartInfo(fullPath)
        {
            UseShellExecute = true,
        });
    }

    public void OpenWith(string fullPath)
    {
        var application = System.Windows.Application.Current;
        application.Dispatcher.Invoke(() =>
        {
            var owner = application.MainWindow is { } window
                ? new System.Windows.Interop.WindowInteropHelper(window).Handle : IntPtr.Zero;
            var info = new OpenAsInfo { File = fullPath, Flags = 4 }; // OAIF_EXEC
            int result = SHOpenWithDialog(owner, ref info);
            if (result != unchecked((int)0x800704C7)) // User cancelled.
                Marshal.ThrowExceptionForHR(result);
        });
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct OpenAsInfo
    {
        public string File;
        public IntPtr Class;
        public uint Flags;
    }

    [DllImport("shell32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int SHOpenWithDialog(IntPtr owner, ref OpenAsInfo info);

    public void Reveal(string fullPath)
    {
        var startInfo = new ProcessStartInfo("explorer.exe")
        {
            UseShellExecute = true,
        };
        startInfo.ArgumentList.Add("/select,");
        startInfo.ArgumentList.Add(fullPath);
        Process.Start(startInfo);
    }
}
