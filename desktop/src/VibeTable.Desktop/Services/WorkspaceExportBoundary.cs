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
    private readonly string _active = DirectoryName(binding.Root);
    private readonly string? _replica = binding.ReplicaRoot is null
        ? null : ReplicaName(binding.ReplicaRoot);

    public string Check(string directory, string? expectedSegment = null)
    {
        string name = DirectoryName(directory);
        // An 8.3 alias can resolve to an unrelated existing delivery folder.
        if (expectedSegment is not null &&
            !string.Equals(Path.GetFileName(name), expectedSegment, StringComparison.OrdinalIgnoreCase))
            throw new DocumentFileOperationException(
                "目标目录名称与所选目录不一致，请选择其他文件夹。", "DOCUMENT_EXPORT_CONFLICT");
        CheckName(name);
        return name;
    }

    public void CheckTarget(string openedDirectory, string relative) =>
        CheckName(openedDirectory + Path.DirectorySeparatorChar + relative, file: true);

    private void CheckName(string name, bool file = false)
    {
        // A file occupying a missing ancestor would also prevent recovery.
        if (Contains(_active, name) || (_replica is not null &&
            (Contains(_replica, name) || (file && Contains(name, _replica)))))
            throw new DocumentFileOperationException(
                "请选择工作区以外的导出目录。", "DOCUMENT_EXPORT_CONFLICT");
    }

    // NT names are for comparison only. Do not pass them back to Path.GetFullPath.
    private static bool Contains(string root, string directory) =>
        directory.Equals(root, StringComparison.OrdinalIgnoreCase) ||
        directory.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);

    // A registered replica can be temporarily missing even on an accessible
    // volume. Resolve its nearest existing ancestor, then restore the suffix
    // for comparison, without creating or reading any workspace contents.
    private static string? ReplicaName(string replica)
    {
        string path = Path.TrimEndingDirectorySeparator(replica);
        string missing = "";
        while (true)
        {
            string? name = TryDirectoryName(path, out int error);
            if (name is not null) return name + missing;
            // An unavailable volume/share has no accessible ancestor to resolve.
            // Keep the registered path check; avoid probing it at every depth.
            if (error is 15 or 21 or 53 or 67 or 1167) return null;
            if (error is not (2 or 3)) throw Unavailable();
            string? parent = Path.GetDirectoryName(path);
            if (string.IsNullOrEmpty(parent)) return null;
            missing = Path.DirectorySeparatorChar + Path.GetFileName(path) + missing;
            path = parent;
        }
    }

    private static string DirectoryName(string path) =>
        TryDirectoryName(path, out _) ?? throw Unavailable();

    private static string? TryDirectoryName(string path, out int error)
    {
        error = 0;
        const uint directoryHandle = 0x02000000; // FILE_FLAG_BACKUP_SEMANTICS
        const uint volumeNameNt = 2;
        using SafeFileHandle handle = CreateFileW(
            Path.TrimEndingDirectorySeparator(path), 0, FileShare.ReadWrite | FileShare.Delete,
            IntPtr.Zero, FileMode.Open, directoryHandle, IntPtr.Zero);
        if (handle.IsInvalid)
        {
            error = Marshal.GetLastWin32Error();
            return null;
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

    // Creating a long name can make Windows reserve a sibling like REPORT~1.
    // Rank literal short names first at each depth, ancestors before leaves.
    // Equal keys keep the original order, including every ordinary selection.
    public static string ShortNamePriority(string relative)
    {
        if (!relative.Contains('~')) return string.Empty;
        string[] parts = relative.Split(Path.DirectorySeparatorChar);
        var priority = new char[parts.Length];
        for (int i = 0; i < parts.Length; ++i)
        {
            priority[i] = '0';
            if (!parts[i].Contains('~')) continue;
            if (CheckNameLegalDOS8Dot3W(parts[i], IntPtr.Zero, 0, out int spaces, out int legal) == 0)
                throw Unavailable();
            if (legal != 0 && spaces == 0) priority[i] = '1';
        }
        return new string(priority).TrimEnd('0');
    }

    [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int CheckNameLegalDOS8Dot3W(
        string name, IntPtr oemName, uint size, out int hasSpaces, out int isLegal);

    private static DocumentFileOperationException Unavailable() => new(
        "无法核对实际目录，请选择其他导出目录。", "DOCUMENT_EXPORT_CONFLICT");

    [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(
        string name, uint access, FileShare share, IntPtr security, FileMode creation, uint flags, IntPtr template);

    [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern uint GetFinalPathNameByHandleW(
        SafeFileHandle file, StringBuilder path, uint length, uint flags);
}
