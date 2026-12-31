using System.IO;

namespace VibeTable.Desktop.Services;

public sealed partial class WorkspaceDocumentOsAdapter
{
    // Keep slow copies outside the epoch gate. Only the no-replace rename runs at handoff.
    internal sealed class RevisionExport : IDisposable
    {
        private readonly WorkspaceDocumentBinding _binding;
        private readonly WorkspaceExportBoundary _boundary;
        private readonly string _directory;
        private readonly string _opened;
        private readonly string _stem;
        private string? _temporary;

        public RevisionExport(WorkspaceDocumentBinding binding, string directory, string relativePath)
        {
            _binding = binding;
            _boundary = new WorkspaceExportBoundary(binding);
            _directory = ValidateExportDirectory(binding, directory);
            _opened = _boundary.Check(_directory);
            _stem = Path.GetFileNameWithoutExtension(relativePath);
        }

        public string? FileName { get; private set; }

        public bool Delivered { get; private set; }
        public bool NeedsVerification { get; private set; }

        public void Plan(string label, string extension)
        {
            string suffix = $" ({label}){extension}";
            int length = Math.Min(_stem.Length, 255 - suffix.Length);
            if (length > 0 && char.IsHighSurrogate(_stem[length - 1])) length--;
            FileName = _stem[..length].TrimEnd() + suffix;
            CheckDestination(FileName);
        }

        public void CheckPlannedDestination() => CheckDestination(FileName ?? throw new InvalidOperationException());

        public async Task StageAsync(Stream source, CancellationToken token)
        {
            string stagingName = $".vibetable-revision-{Guid.NewGuid():N}.tmp";
            CheckPlannedDestination();
            string stagingPath = CheckDestination(stagingName);
            try
            {
                await using var stream = new FileStream(stagingPath, FileMode.CreateNew, FileAccess.Write,
                    FileShare.None, 64 * 1024, FileOptions.Asynchronous);
                _temporary = stagingPath;
                _boundary.CheckCreated(_opened);
                await source.CopyToAsync(stream, token).ConfigureAwait(false);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                throw new DocumentFileOperationException("无法写入导出目录。", "DOCUMENT_REVISION_EXPORT_FAILED");
            }
        }

        private string CheckDestination(string name)
        {
            string current = _boundary.Check(ValidateExportDirectory(_binding, _directory));
            if (!string.Equals(current, _opened, StringComparison.OrdinalIgnoreCase))
                throw new DocumentFileOperationException("导出目录已变化。", "DOCUMENT_EXPORT_CONFLICT");
            _boundary.CheckTarget(current, name);
            _boundary.CheckNewNames(current, [name], 0);
            string path = Path.Combine(_directory, name);
            if (ExportAttributes(path) is not null) throw ExportOccupied();
            return path;
        }

        public void Commit()
        {
            if (_temporary is null || FileName is null) throw new InvalidOperationException();
            string path = CheckDestination(FileName);
            try
            {
                File.Move(_temporary, path, overwrite: false);
                _temporary = null;
                _boundary.CheckCreated(_opened);
                Delivered = true;
            }
            catch (IOException) when (_temporary is not null && (File.Exists(path) || Directory.Exists(path)))
            {
                throw ExportOccupied();
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or DocumentFileOperationException)
            {
                NeedsVerification = true;
                throw new DocumentFileOperationException(
                    "导出中断，请先核对目标文件夹。", "DOCUMENT_EXPORT_INTERRUPTED");
            }
        }

        public void Dispose()
        {
            if (_temporary is null) return;
            try { File.Delete(_temporary); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                System.Diagnostics.Trace.TraceWarning("Unable to remove temporary revision export.");
            }
        }
    }
}
