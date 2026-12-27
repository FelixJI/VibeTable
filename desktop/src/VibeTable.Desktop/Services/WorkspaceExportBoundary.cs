using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace VibeTable.Desktop.Services;

// A single export can use a drive letter, a volume GUID or a mapped path.
// Compare the directories Windows opened, without inspecting the contents
// of arbitrary ancestors of the selected directory.
internal sealed class WorkspaceExportBoundary(WorkspaceDocumentBinding binding)
{
    private readonly string _active = DirectoryName(binding.Root)!;
    private readonly string? _replica = binding.ReplicaRoot is null
        ? null : DirectoryName(binding.ReplicaRoot, allowOffline: true);

    public void Check(string directory)
    {
        string name = DirectoryName(directory)!;
        if (Contains(_active, name) || (_replica is not null && Contains(_replica, name)))
            throw new DocumentFileOperationException(
                "请选择工作区以外的导出目录。", "DOCUMENT_EXPORT_CONFLICT");
    }

    // NT names are for comparison only. Do not pass them back to Path.GetFullPath.
    private static bool Contains(string root, string directory) =>
        directory.Equals(root, StringComparison.OrdinalIgnoreCase) ||
        directory.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);

    private static string? DirectoryName(string path, bool allowOffline = false)
    {
        const uint directoryHandle = 0x02000000; // FILE_FLAG_BACKUP_SEMANTICS
        const uint volumeNameNt = 2;
        using SafeFileHandle handle = CreateFileW(
            Path.TrimEndingDirectorySeparator(path), 0, FileShare.ReadWrite | FileShare.Delete,
            IntPtr.Zero, FileMode.Open, directoryHandle, IntPtr.Zero);
        if (handle.IsInvalid)
        {
            // Missing path, disconnected disk or unavailable network share.
            // The registered replica path is still protected by the path check.
            if (allowOffline && Marshal.GetLastWin32Error() is 2 or 3 or 15 or 21 or 53 or 67 or 1167)
                return null;
            throw Unavailable();
        }
        var name = new StringBuilder(512);
        uint length = GetFinalPathNameByHandleW(handle, name, (uint)name.Capacity, volumeNameNt);
        if (length >= name.Capacity && length <= 32768)
        {
            name = new StringBuilder((int)length);
            length = GetFinalPathNameByHandleW(handle, name, (uint)name.Capacity, volumeNameNt);
        }
        if (length == 0 || length >= name.Capacity) throw Unavailable();
        return name.ToString().TrimEnd(Path.DirectorySeparatorChar);
    }

    private static DocumentFileOperationException Unavailable() => new(
        "无法核对实际目录，请选择其他导出目录。", "DOCUMENT_EXPORT_CONFLICT");

    [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(
        string name, uint access, FileShare share, IntPtr security, FileMode creation, uint flags, IntPtr template);

    [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern uint GetFinalPathNameByHandleW(
        SafeFileHandle file, StringBuilder path, uint length, uint flags);
}
