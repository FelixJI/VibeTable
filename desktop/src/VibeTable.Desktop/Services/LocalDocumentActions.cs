using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;

namespace VibeTable.Desktop.Services;

public interface ILocalDocumentActions
{
    void Open(string fullPath);
    void Reveal(string fullPath);
    void OpenWith(string fullPath);
}

/// <summary>Observes the actual Shell input for small packaged-test fixtures, outside the web bridge.</summary>
internal sealed class TestModeLocalDocumentActions(
    string? controlsDirectory, Func<string?> nativeObservationSource, ILocalDocumentActions shell) : ILocalDocumentActions
{
    public void Open(string fullPath)
    {
        // The existing native FileDrop journey separately arms and validates its exact synthetic TXT.
        if (string.Equals(fullPath, nativeObservationSource(), StringComparison.OrdinalIgnoreCase))
        {
            shell.Open(fullPath);
            return;
        }
        Observe(fullPath, "open");
    }

    public void OpenWith(string fullPath) => Observe(fullPath, "chooseApplication");
    public void Reveal(string fullPath) => shell.Reveal(fullPath);

    private void Observe(string fullPath, string action)
    {
        if (controlsDirectory is null) throw new InvalidOperationException("Missing document test controls.");
        string arm = Path.Combine(controlsDirectory, "document-open-arm.txt");
        string result = Path.Combine(controlsDirectory, "document-open-result.json");
        string temporary = result + $".{Guid.NewGuid():N}.tmp";
        UpdateProcessCommand.RejectReparsePointChainsToVolumeRoot(fullPath);
        UpdateProcessCommand.RejectReparsePointChainsToVolumeRoot(arm, result, temporary);
        if (new FileInfo(arm).Length > 64 || !Guid.TryParseExact(File.ReadAllText(arm).Trim(), "D", out Guid operationId)
            || operationId == Guid.Empty) throw new InvalidDataException("Invalid document test control.");
        File.Delete(arm);
        using var input = new FileStream(fullPath, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (input.Length > 64 * 1024) throw new InvalidDataException("Document test fixture exceeds 64 KiB.");
        byte[] bytes = new byte[checked((int)input.Length)];
        input.ReadExactly(bytes);
        var output = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        try
        {
            using (output)
                JsonSerializer.Serialize(output, new
                {
                    operationId, action, hostProcessId = Environment.ProcessId,
                    readOnly = File.GetAttributes(input.SafeFileHandle).HasFlag(FileAttributes.ReadOnly),
                    bytesBase64 = bytes,
                });
            File.Move(temporary, result, overwrite: true);
        }
        catch
        {
            File.Delete(temporary);
            throw;
        }
    }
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
