using System.IO;
using System.Text.Json;
using System.Text.Json.Serialization;
using VibeTable.Contracts;
using VibeTable.Workspace.Diff;

namespace VibeTable.Desktop.Services;

/// <summary>
/// Native file-system adapter for documents owned by the active workspace-v2
/// Sidecar. It keeps no document topology: every UUID/path pair is obtained
/// from a Sidecar document query and wrapped in an expiring session handle.
/// </summary>
public sealed class WorkspaceDocumentOsAdapter : IWorkspaceDocumentCommands, IDisposable
{
    public const string QueryDocumentsMethod = "fileHistory.queryDocuments";
    public const string QueryRecordDocumentsMethod = "fileHistory.queryRecordDocuments";
    public const string ImportDocumentMethod = "fileHistory.import";
    public const string RelinkDocumentMethod = "fileHistory.relink";
    public const string MaterializeDiffPairMethod =
        "fileHistory.materializeDiffPair";
    public const string AssertEffectiveRevisionMethod =
        "fileHistory.assertEffectiveRevision";

    private readonly Func<WorkspaceDocumentBinding?> _bindingProvider;
    private readonly DocumentCapabilityStore _capabilities;
    private readonly ILocalDocumentActions _actions;
    private readonly ILocalDocumentPreview _preview;
    private readonly ILocalDocumentFilePicker _filePicker;
    private readonly IWorkspaceHostEpochLeaseSource? _epochLeaseSource;
    private readonly DocumentDiffArtifactBroker? _diffArtifacts;
    private readonly WorkspaceDocumentDiffCoordinator? _diffCoordinator;
    private readonly WorkspaceDocumentDiffCoordinator? _pluginDiffCoordinator;
    private readonly SemaphoreSlim _listGate = new(1, 1);
    private sealed class ImportItem(string relativePath, string source, bool directory = false)
    {
        public string RelativePath { get; } = relativePath;
        public string Source { get; } = source;
        public bool Directory { get; } = directory;
        public bool Sent { get; set; }
        public Guid OperationId { get; } = Guid.NewGuid();
        public string GrantId { get; } = $"host-path-grant://{Guid.NewGuid():D}";
        public bool Confirmed { get; set; }
    }

    private sealed record FolderImport(Guid Workspace, ulong Epoch, string Source, string Destination)
    {
        public Dictionary<string, ImportItem> Items { get; } = new(StringComparer.OrdinalIgnoreCase);
    }
    private readonly List<FolderImport> _folderImports = [];
    private int _folderImportBusy;

    private sealed record PasteProgress(Guid Workspace, ulong Epoch, string Folder, uint Sequence, string[] Sources, int Next, ImportItem? Item = null);
    private PasteProgress? _pendingPaste;
    private int _pasteBusy;
    private uint _cutClipboardSequence;

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern uint GetClipboardSequenceNumber();

    private long _sequence;
    private bool _disposed;
    internal DocumentPreviewPane? Pane { get; }

    public WorkspaceDocumentOsAdapter(
        Func<WorkspaceDocumentBinding?> bindingProvider,
        DocumentCapabilityStore capabilities,
        ILocalDocumentActions actions,
        ILocalDocumentPreview preview,
        ILocalDocumentFilePicker filePicker)
        : this(
            bindingProvider,
            capabilities,
            actions,
            preview,
            filePicker,
            epochLeaseSource: null,
            diffEngine: null,
            diffTempRoot: null)
    {
    }

    internal WorkspaceDocumentOsAdapter(
        Func<WorkspaceDocumentBinding?> bindingProvider,
        DocumentCapabilityStore capabilities,
        ILocalDocumentActions actions,
        ILocalDocumentPreview preview,
        ILocalDocumentFilePicker filePicker,
        IWorkspaceHostEpochLeaseSource? epochLeaseSource,
        IDocumentDiffEngine? diffEngine,
        string? diffTempRoot, string? diffWorkerExecutablePath = null, DocumentPreviewPane? pane = null)
    {
        _bindingProvider = bindingProvider
            ?? throw new ArgumentNullException(nameof(bindingProvider));
        _capabilities = capabilities
            ?? throw new ArgumentNullException(nameof(capabilities));
        _actions = actions ?? throw new ArgumentNullException(nameof(actions));
        Pane = pane;
        _preview = preview ?? throw new ArgumentNullException(nameof(preview));
        _filePicker = filePicker
            ?? throw new ArgumentNullException(nameof(filePicker));
        _epochLeaseSource = epochLeaseSource;
        if (diffEngine is not null && !string.IsNullOrWhiteSpace(diffTempRoot))
        {
            if (epochLeaseSource is null)
                throw new ArgumentException(
                    "Document diff requires a workspace epoch lease source.");
            _diffArtifacts = new DocumentDiffArtifactBroker(diffTempRoot);
            _diffCoordinator = new WorkspaceDocumentDiffCoordinator(
                epochLeaseSource,
                diffEngine,
                _diffArtifacts, diffWorkerExecutablePath, canExportComparisonArtifact: true);
            _pluginDiffCoordinator = new WorkspaceDocumentDiffCoordinator(epochLeaseSource, diffEngine,
                _diffArtifacts, diffWorkerExecutablePath, retainContext: true);
        }
        else if (diffEngine is not null || diffTempRoot is not null)
        {
            throw new ArgumentException(
                "Document diff dependencies must be configured together.");
        }
    }

    public async Task<DocumentListPayload> ListGlobalAsync(
        CancellationToken cancellationToken,
        DocumentQueryInput? query = null)
    {
        WorkspaceDocumentBinding binding = RequireBinding();
        // The gateway orders HTTP exchanges; this gate also orders the
        // subsequent capability revocation and publication for each list.
        // Resume queued reads on the caller's dispatcher. Acquiring the host
        // sequence and entering the shared gateway must be one UI turn, or a
        // later version-tree request can overtake the waiting list.
        await _listGate.WaitAsync(cancellationToken);
        try
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            DocumentQueryPage documents = await ReadDocumentsAsync(
                binding,
                query ?? DocumentQueryInput.Default,
                cancellationToken).ConfigureAwait(false);
            if (query?.Cursor is null)
                _capabilities.RevokeAll();
            DocumentBridgeEntry[] entries = documents.Documents
                .Select(document => CreateEntry(binding, document))
                .ToArray();
            return new DocumentListPayload(
                null,
                null,
                entries,
                documents.NextCursor,
                documents.TopologyRevision,
                documents.RecordSummary);
        }
        finally
        {
            _listGate.Release();
        }
    }

    public Task<DocumentListPayload> ListRecordAsync(
        string collection,
        string itemId,
        CancellationToken cancellationToken)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(collection);
        ArgumentException.ThrowIfNullOrWhiteSpace(itemId);
        cancellationToken.ThrowIfCancellationRequested();
        // v2 owns file topology but has no record-link model. Returning no
        // entries is the only non-authoritative representation.
        return Task.FromResult(
            new DocumentListPayload(collection, itemId, [], null, 0));
    }

    public void Open(string handle)
        => _actions.Open(ResolveExisting(handle, "open"));

    internal Task OpenRevisionAsync(string handle, Guid documentId, Guid revisionId,
        bool requireEffective, Func<bool> isCurrentWorkspace)
    {
        WorkspaceDocumentBinding binding = RequireBinding();
        // Managed copies use immutable history, not the presence or permissions of a local working file.
        DocumentCapabilityDescriptor descriptor = Resolve(handle, "diff", binding);
        if (descriptor.DocumentId != documentId || revisionId == Guid.Empty ||
            descriptor.EffectiveRevisionId is not Guid effective || effective == Guid.Empty ||
            (requireEffective && revisionId != effective) ||
            _diffCoordinator is null || !binding.RpcMethods.Contains(MaterializeDiffPairMethod) ||
            !binding.RpcMethods.Contains(AssertEffectiveRevisionMethod))
            throw new DocumentFileOperationException("无法读取引用的文件版本。", "DOCUMENT_REVISION_UNAVAILABLE");
        var format = new RevisionCopyFormat(descriptor.RelativePath, requireEffective);
        return _diffCoordinator.OpenRevisionAsync(binding, documentId, revisionId, effective, format, path =>
        {
            if (!isCurrentWorkspace() || _disposed || _bindingProvider() is not { } current ||
                current.WorkspaceId != binding.WorkspaceId || current.SessionEpoch != binding.SessionEpoch ||
                !ReferenceEquals(current.Gateway, binding.Gateway))
                throw new DocumentFileOperationException("工作区会话已切换。", "DOCUMENT_SESSION_STALE");
            _ = Resolve(handle, "diff", current);
            _actions.Open(path);
        });
    }

    public void Reveal(string handle)
        => _actions.Reveal(ResolveExisting(handle, "reveal"));

    public void OpenWith(string handle)
        => _actions.OpenWith(ResolveExisting(handle, "open"));

    internal async Task<PaneOpenResult> OpenPaneAsync(string handle, Guid id, PaneBounds bounds,
        Action authorizeDisplay, Action unexpectedExit)
    {
        string path = ResolveExisting(handle, "preview");
        var grant = Resolve(handle, "inlinePreview", RequireBinding());
        // Active web content remains inert on selection. It requires an explicit system preview.
        if (Pane is null || Path.GetExtension(path).ToLowerInvariant() is not
            (".docx" or ".xlsx" or ".pptx" or ".doc" or ".xls" or ".ppt" or ".pdf" or ".rtf"
             or ".png" or ".jpg" or ".jpeg" or ".bmp" or ".tif" or ".tiff"))
            return PaneOpenResult.Unavailable;
        var result = await Pane.OpenAsync(id, path, bounds, authorizeDisplay, unexpectedExit).ConfigureAwait(false);
        if (result == PaneOpenResult.Dismissed)
        {
            var binding = _bindingProvider();
            if (_disposed || binding is null ||
                !_capabilities.IsSessionCurrent(grant, binding.WorkspaceId, binding.SessionEpoch))
                return PaneOpenResult.Unavailable;
        }
        return result;
    }

    public void Preview(string handle) => Preview(handle, static () => { });

    internal void Preview(string handle, Action requireCurrent)
    {
        requireCurrent();
        string path = ResolveExisting(handle, "preview");
        _preview.Show(path, () =>
        {
            requireCurrent();
            WorkspaceDocumentBinding binding = RequireBinding();
            // Drain and protection begin before the old epoch is retired.
            if (binding.Phase != WorkspaceSessionPhase.Idle)
                throw new DocumentFileOperationException(
                    "工作区正在切换，请稍后重新预览。", "DOCUMENT_SESSION_STALE");
            Resolve(handle, "preview", binding);
        });
    }

    public async Task<int> TransferAsync(string action, string[] handles, string folder, Action filePasted)
    {
        WorkspaceDocumentBinding binding = action is "paste" or "cut" ? RequireWritableBinding() : RequireBinding();
        if (action is "cut" or "checkCut")
        {
            const string format = "VibeTable.WorkspaceCut";
            return await System.Windows.Application.Current.Dispatcher.InvokeAsync(() =>
            {
                if (action == "cut")
                {
                    System.Windows.Clipboard.SetData(format, "1");
                    _cutClipboardSequence = GetClipboardSequenceNumber();
                    return handles.Length;
                }
                return _cutClipboardSequence != 0 && System.Windows.Clipboard.ContainsData(format)
                    && GetClipboardSequenceNumber() == _cutClipboardSequence ? 1 : 0;
            });
        }
        if (action == "paste")
        {
            var clipboard = await System.Windows.Application.Current.Dispatcher.InvokeAsync(() =>
            {
                uint sequence = GetClipboardSequenceNumber();
                var paths = System.Windows.Clipboard.GetFileDropList().Cast<string>().ToArray();
                if (sequence != GetClipboardSequenceNumber())
                    throw new DocumentFileOperationException("剪贴板已更新，请重新粘贴。", "DOCUMENT_CLIPBOARD_CHANGED");
                return (sequence, paths);
            });
            return await PasteFilesAsync(binding, clipboard.sequence, clipboard.paths, folder, filePasted).ConfigureAwait(false);
        }
        if (action == "copy")
        {
            await System.Windows.Application.Current.Dispatcher.InvokeAsync(() =>
            {
                var files = new System.Collections.Specialized.StringCollection();
                files.AddRange(handles.Select(ResolveDragOutPath).ToArray());
                System.Windows.Clipboard.SetFileDropList(files);
            });
            return handles.Length;
        }
        string? destination = await _filePicker.PickFileAsync(DocumentFilePickPurpose.ExportFolder, null, CancellationToken.None).ConfigureAwait(false);
        if (destination is null) return 0;
        string directory = ValidateExportDirectory(binding, destination);
        string[] paths = handles.Select(ResolveDragOutPath).ToArray();
        ExportFiles(binding, directory, paths, action == "exportFolders");
        return paths.Length;
    }

    private static void ExportFiles(WorkspaceDocumentBinding binding, string directory, string[] sources, bool keepFolders)
    {
        var boundary = new WorkspaceExportBoundary(binding);
        string openedDirectory = boundary.Check(directory);
        string files = Path.Combine(binding.Root, "files");
        var targets = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var plan = new List<(string Source, string Target, string Relative)>(sources.Length);
        foreach (string source in sources)
        {
            string relative = keepFolders ? Path.GetRelativePath(files, source) : Path.GetFileName(source);
            string target = Path.GetFullPath(Path.Combine(directory, relative));
            // A user may pick an ancestor of the workspace. Check the expanded
            // target, even though the picker directory itself was validated.
            if (!IsWithin(directory, target) || InWorkspace(binding, target))
                throw new DocumentFileOperationException(
                    "请选择工作区以外的导出目录。", "DOCUMENT_EXPORT_CONFLICT");
            boundary.CheckTarget(openedDirectory, relative);
            if (!targets.Add(target))
                throw new DocumentFileOperationException(
                    "所选文件中有同名项，请分开导出。", "DOCUMENT_EXPORT_DUPLICATE");
            plan.Add((source, target, relative));
        }

        // Check every destination before creating even the first subfolder.
        foreach (var item in plan)
        {
            CheckExportParents(boundary, directory, openedDirectory, item.Relative, create: false);
            if (ExportAttributes(item.Target) is not null)
                throw ExportOccupied();
        }

        var ordered = plan.OrderByDescending(
            item => WorkspaceExportBoundary.ShortNamePriority(item.Relative), StringComparer.Ordinal).ToArray();

        // A target can still arrive after preflight. Never overwrite or remove
        // files in the user's folder, including copies already handed off.
        try
        {
            foreach (var (source, target, relative) in ordered)
            {
                ValidateExportDirectory(binding, directory);
                string currentDirectory = boundary.Check(directory);
                boundary.CheckTarget(currentDirectory, relative);
                string parent = CheckExportParents(boundary, directory, currentDirectory, relative, create: true);
                File.Copy(source, target, overwrite: false);
                boundary.CheckCreated(parent);
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or DocumentFileOperationException)
        {
            throw new DocumentFileOperationException(
                "导出中断，部分文件可能已写入。请先核对目标文件夹。", "DOCUMENT_EXPORT_INTERRUPTED");
        }
    }

    private static string CheckExportParents(
        WorkspaceExportBoundary boundary, string directory, string opened, string relative, bool create)
    {
        // Normalizing the combined target may already expand a DOS short name.
        // Preserve each original segment for comparison with the opened folder.
        string[] parts = relative.Split(Path.DirectorySeparatorChar);
        string parent = directory;
        for (int i = 0; i < parts.Length - 1; ++i)
        {
            string segment = parts[i];
            parent = Path.Combine(parent, segment);
            FileAttributes? attributes = ExportAttributes(parent);
            if (attributes is null)
            {
                boundary.CheckNewNames(opened, parts, i);
                if (!create) return opened;
                Directory.CreateDirectory(parent);
                boundary.CheckCreated(opened);
                attributes = File.GetAttributes(parent);
            }
            if (attributes.Value.HasFlag(FileAttributes.ReparsePoint))
                throw new DocumentFileOperationException(
                    "导出目录包含链接，请选择其他文件夹。", "DOCUMENT_EXPORT_CONFLICT");
            if (!attributes.Value.HasFlag(FileAttributes.Directory)) throw ExportOccupied();
            opened = boundary.Check(parent, segment);
        }
        boundary.CheckNewNames(opened, parts, parts.Length - 1);
        return opened;
    }

    private static FileAttributes? ExportAttributes(string path)
    {
        try
        {
            // A missing name is normal for every new target and most ancestors.
            FileAttributes attributes = new FileInfo(path).Attributes;
            return attributes == (FileAttributes)(-1) ? null : attributes;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            throw new DocumentFileOperationException(
                "无法核对目标，请选择其他文件夹。", "DOCUMENT_EXPORT_CONFLICT");
        }
    }

    private static DocumentFileOperationException ExportOccupied() => new(
        "目标中已有同名文件或文件夹，请选择其他文件夹。", "DOCUMENT_EXPORT_OCCUPIED");

    internal Task<int> PasteFilesAsync(uint sequence, string[] sources, string folder, Action filePasted)
        => PasteFilesAsync(RequireWritableBinding(), sequence, sources, folder, filePasted);

    private async Task<int> PasteFilesAsync(WorkspaceDocumentBinding binding, uint sequence, string[] sources, string folder, Action filePasted)
    {
        if (sources.Length is 0 or > 500)
            throw new DocumentFileOperationException("请复制 1 至 500 个文件后再粘贴。", "DOCUMENT_CLIPBOARD_EMPTY");
        if (Interlocked.Exchange(ref _pasteBusy, 1) != 0)
            throw new DocumentFileOperationException("正在粘贴，请等待本次操作完成。", "DOCUMENT_PASTE_BUSY");
        try
        {
            var pending = _pendingPaste;
            if (pending is null || pending.Workspace != binding.WorkspaceId || pending.Epoch != binding.SessionEpoch ||
                !string.Equals(pending.Folder, folder, StringComparison.OrdinalIgnoreCase) || pending.Sequence != sequence ||
                !pending.Sources.SequenceEqual(sources, StringComparer.OrdinalIgnoreCase))
                pending = new PasteProgress(binding.WorkspaceId, binding.SessionEpoch, folder, sequence, sources, 0);
            int start = pending.Next;
            try
            {
                while (pending.Next < sources.Length)
                {
                    var current = RequireWritableBinding();
                    if (current.WorkspaceId != binding.WorkspaceId || current.SessionEpoch != binding.SessionEpoch)
                        throw new DocumentFileOperationException("工作区会话已切换。", "DOCUMENT_SESSION_STALE");
                    string source = sources[pending.Next];
                    var item = pending.Item;
                    bool replay = item is not null;
                    if (item is null)
                    {
                        string name = Path.GetFileName(source);
                        string relative = InFolder(folder, name);
                        for (int suffix = 2; Path.Exists(ResolveWorkspacePath(binding.Root, relative)); suffix++)
                            relative = InFolder(folder, $"{Path.GetFileNameWithoutExtension(name)} ({suffix}){Path.GetExtension(name)}");
                        item = new ImportItem(relative, source);
                        pending = pending with { Item = item };
                    }
                    bool existing = replay && File.Exists(ResolveWorkspacePath(binding.Root, item.RelativePath));
                    await ImportFromHostPathAsync(binding, source, CancellationToken.None, item.RelativePath, item).ConfigureAwait(false);
                    if (existing && File.Exists(source) && !await MatchesImportedFileAsync(binding, source, item.RelativePath, CancellationToken.None).ConfigureAwait(false))
                        throw ChangedImport(item.RelativePath);
                    pending = pending with { Next = pending.Next + 1, Item = null };
                    _pendingPaste = pending;
                    filePasted();
                }
            }
            catch (Exception error)
            {
                if (error is DocumentFileOperationException { Code: "filehistory.path_conflict" })
                    pending = pending with { Item = null };
                _pendingPaste = pending;
                string completed = string.Join("、", sources.Take(pending.Next).Select(Path.GetFileName));
                string remaining = string.Join("、", sources.Skip(pending.Next).Select(Path.GetFileName));
                string detail = error is DocumentFileOperationException failure ? failure.Message : "本项未能确认导入。";
                throw new DocumentFileOperationException(
                    $"已确认完成 {pending.Next} 项{(pending.Next == 0 ? "" : $"（{completed}）")}。剩余 {sources.Length - pending.Next} 项（{remaining}）。{detail} 再次粘贴将从未完成项继续。",
                    "DOCUMENT_PASTE_FAILED");
            }
            _pendingPaste = null;
            return pending.Next - start;
        }
        finally
        {
            Volatile.Write(ref _pasteBusy, 0);
        }
    }

    public void ValidateInlinePreviewHandle(string handle)
        => _ = Resolve(handle, "inlinePreview", RequireBinding());

    public async Task<object> ReadInlinePreviewAsync(string handle, bool asText)
    {
        string path = ResolveExisting(handle, "inlinePreview");
        string? imageType = Path.GetExtension(path).ToLowerInvariant() switch
        {
            ".png" => "image/png",
            ".jpg" or ".jpeg" => "image/jpeg",
            ".gif" => "image/gif",
            ".webp" => "image/webp",
            _ => null,
        };
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        const int maxCharacters = 16 * 1024;
        if (!asText && Path.GetExtension(path).ToLowerInvariant() is ".docx" or ".xlsx" or ".pptx")
        {
            if (stream.Length > 8L * 1024 * 1024) return new { kind = "unavailable" };
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            var content = new DocumentContentSource(Path.GetFileName(path), null, stream.Length,
                _ => ValueTask.FromResult<Stream>(stream));
            string? visible;
            try
            {
                string extension = Path.GetExtension(path).ToLowerInvariant();
                if (extension is ".docx" or ".xlsx")
                {
                    return await Task.Run(() => VibeTable.DocumentDiff.OpenXml.OpenXmlDocumentDiffEngine
                        .ReadLayoutPreview(stream, extension == ".xlsx", timeout.Token), timeout.Token).ConfigureAwait(false);
                }
                visible = await VibeTable.DocumentDiff.OpenXml.OpenXmlDocumentDiffEngine.ReadPreviewTextAsync(content, timeout.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (timeout.IsCancellationRequested)
            {
                return new { kind = "unavailable" };
            }
            if (string.IsNullOrWhiteSpace(visible)) return new { kind = "unavailable" };
            return new { kind = "text", text = visible[..Math.Min(visible.Length, maxCharacters)], truncated = visible.Length > maxCharacters };
        }
        if (imageType is not null && !asText)
        {
            if (stream.Length > 1024 * 1024) return new { kind = "unavailable" };
            byte[] image = new byte[checked((int)stream.Length)];
            stream.ReadExactly(image);
            return new { kind = "image", source = $"data:{imageType};base64,{Convert.ToBase64String(image)}" };
        }
        // Only return a bounded plain-text excerpt. Binary and rich content must never be interpreted as HTML.
        using var reader = new StreamReader(stream, new System.Text.UTF8Encoding(false, true), detectEncodingFromByteOrderMarks: true);
        char[] buffer = new char[maxCharacters + 1];
        try
        {
            int count = reader.ReadBlock(buffer, 0, buffer.Length);
            string text = new(buffer, 0, Math.Min(count, maxCharacters));
            if (text.Any(ch => char.IsControl(ch) && ch is not ('\r' or '\n' or '\t')))
                return new { kind = "unavailable" };
            return new { kind = "text", text, truncated = count > maxCharacters };
        }
        catch (System.Text.DecoderFallbackException)
        {
            return new { kind = "unavailable" };
        }
    }

    public string ResolveDragOutPath(string handle)
        => ResolveExisting(handle, "dragOut");

    public Task<DocumentDiffSessionResult> CompareAsync(
        string handle,
        string historicalRevisionId,
        string expectedEffectiveRevisionId,
        CancellationToken cancellationToken)
    {
        WorkspaceDocumentBinding binding = RequireBinding();
        DocumentCapabilityDescriptor descriptor = Resolve(
            handle,
            "diff",
            binding);
        if (_diffCoordinator is null)
            throw new DocumentFileOperationException(
                "当前桌面宿主未提供文档比较能力。",
                "DOCUMENT_DIFF_UNAVAILABLE");
        return _diffCoordinator.CompareAsync(
            binding,
            descriptor,
            handle,
            historicalRevisionId,
            expectedEffectiveRevisionId,
            cancellationToken);
    }

    internal (WorkspaceDocumentBinding Binding, WorkspaceDocumentDiffCoordinator Coordinator) BindPluginDiff(
        PluginProjectContext project)
    {
        WorkspaceDocumentBinding? binding = _bindingProvider();
        if (_disposed || binding is null || binding.SessionEpoch != project.SessionGeneration ||
            $"local:{binding.WorkspaceId:N}" != project.ProjectKey)
            throw new PluginSurfacePolicyException("plugin_session_stale", "插件工作区已变更。");
        if (_pluginDiffCoordinator is null || !binding.RpcMethods.Contains(QueryDocumentsMethod) ||
            !binding.RpcMethods.Contains(MaterializeDiffPairMethod) || !binding.RpcMethods.Contains(AssertEffectiveRevisionMethod))
            throw new PluginSurfacePolicyException("plugin_api_unsupported", "当前工作区不支持文档比较。");
        return (binding, _pluginDiffCoordinator);
    }

    internal async Task<DocumentDiffSessionResult> OpenPluginDiffAsync(WorkspaceDocumentBinding binding,
        WorkspaceDocumentDiffCoordinator coordinator, Guid documentId, Guid historical, Guid effective,
        CancellationToken token)
    {
        var query = DocumentQueryInput.Default with
        {
            Filters = [new DocumentFilterInput { Field = "documentId", Operator = "eq",
                Value = JsonSerializer.SerializeToElement(documentId) }],
            Limit = 1,
        };
        var page = await ReadDocumentsAsync(binding, query, token).ConfigureAwait(false);
        if (page.Documents is not [var doc] || doc.DocumentId != documentId ||
            doc.Status != FileDocumentStatus.Active || doc.EffectiveRevisionId != effective)
            return DocumentDiffSessionResult.Failed(DocumentDiffSessionFailure.Stale);
        return await coordinator.CompareAsync(binding, documentId, doc.RelativePath, doc.EffectiveRevisionId,
            documentId.ToString("D"), historical.ToString("D"), effective.ToString("D"), token).ConfigureAwait(false);
    }

    public Task<DocumentDiffChangePageResult> ReadDiffPageAsync(DocumentDiffChangePageRequest request,
        CancellationToken cancellationToken)
        => (_diffCoordinator ?? throw new DocumentFileOperationException(
            "文档比较不可用。", "DOCUMENT_DIFF_UNAVAILABLE"))
            .ReadPageAsync(RequireBinding(), request, cancellationToken);

    public void CloseDiffSession(Guid sessionId) => _diffCoordinator?.CloseSession(sessionId);
    public void CloseDiffSessions()
    {
        _diffCoordinator?.CloseAllSessions();
        _diffArtifacts?.CloseRevisionCopies();
    }

    public async Task<DocumentDiffExportResult> ExportDiffReportAsync(
        Guid sessionId,
        string format,
        CancellationToken cancellationToken)
    {
        WorkspaceDocumentBinding binding = RequireBinding();
        WorkspaceDocumentDiffCoordinator coordinator = _diffCoordinator
            ?? throw new DocumentFileOperationException(
                "当前桌面宿主未提供差异报告导出能力。", "DOCUMENT_DIFF_EXPORT_UNAVAILABLE");
        var request = new DocumentDiffExportRequest(sessionId, format);
        if (!coordinator.HasSession(sessionId))
            return DocumentDiffExportResult.Failed(sessionId, format, "sessionExpired");
        string? destination;
        try
        {
            destination = await _filePicker.PickFileAsync(
                DocumentFilePickPurpose.ExportDiffReport, null, cancellationToken).ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            return DocumentDiffExportResult.Failed(sessionId, format, "cancelled");
        }
        if (_disposed || _bindingProvider() is not WorkspaceDocumentBinding current ||
            current.WorkspaceId != binding.WorkspaceId || current.SessionEpoch != binding.SessionEpoch ||
            !coordinator.HasSession(sessionId))
            return DocumentDiffExportResult.Failed(sessionId, format, "stale");
        if (destination is null) return DocumentDiffExportResult.Cancelled(sessionId, format);
        string directory = ValidateExportDirectory(binding, destination);
        new WorkspaceExportBoundary(binding).Check(directory);
        return await coordinator.ExportAsync(binding, request, directory, cancellationToken).ConfigureAwait(false);
    }

    private static bool InWorkspace(WorkspaceDocumentBinding binding, string target)
        => IsWithin(binding.Root, target) ||
            (binding.ReplicaRoot is not null && IsWithin(binding.ReplicaRoot, target));

    private static string ValidateExportDirectory(WorkspaceDocumentBinding binding, string destination)
    {
        if (!Path.IsPathFullyQualified(destination))
            throw new DocumentFileOperationException("导出目录不可用。", "DOCUMENT_EXPORT_CONFLICT");
        var directory = new DirectoryInfo(destination);
        for (DirectoryInfo? parent = directory; parent is not null; parent = parent.Parent)
        {
            if (!parent.Exists || parent.Attributes.HasFlag(FileAttributes.ReparsePoint))
                throw new DocumentFileOperationException(
                    "导出目录不存在或已移动，请重新选择。", "DOCUMENT_EXPORT_CONFLICT");
        }
        if (InWorkspace(binding, directory.FullName))
            throw new DocumentFileOperationException(
                "请选择工作区以外的导出目录。", "DOCUMENT_EXPORT_CONFLICT");
        return directory.FullName;
    }

    public async Task<WorkspaceDocumentImportResult?> ImportFromPickerAsync(
        CancellationToken cancellationToken, string destinationFolder = "")
    {
        WorkspaceDocumentBinding binding = RequireWritableBinding();
        string? source = await _filePicker.PickFileAsync(
            DocumentFilePickPurpose.Import,
            suggestedFileName: null,
            cancellationToken).ConfigureAwait(false);
        return string.IsNullOrWhiteSpace(source)
            ? null
            : await ImportFromHostPathAsync(
                binding,
                source,
                cancellationToken, InFolder(destinationFolder, Path.GetFileName(source))).ConfigureAwait(false);
    }

    private static bool IsWithin(string directory, string candidate)
    {
        string relative = Path.GetRelativePath(directory, candidate);
        return !Path.IsPathRooted(relative) && relative != ".." &&
            !relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal);
    }

    public async IAsyncEnumerable<WorkspaceDocumentImportResult> ImportFolderFromPickerAsync(
        [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken, string destinationFolder = "")
    {
        WorkspaceDocumentBinding binding = RequireWritableBinding();
        string? source = await _filePicker.PickFileAsync(DocumentFilePickPurpose.ImportFolder, null, cancellationToken).ConfigureAwait(false);
        if (source is null) yield break;
        var root = new DirectoryInfo(source);
        if (!root.Exists || root.Parent is null || root.Attributes.HasFlag(FileAttributes.ReparsePoint))
            throw new DocumentFileOperationException("请选择普通文件夹。", "DOCUMENT_FOLDER_IMPORT_FAILED");
        if (IsWithin(root.FullName, binding.Root) || IsWithin(binding.Root, root.FullName))
            throw new DocumentFileOperationException("请选择工作区所在目录以外的文件夹。", "DOCUMENT_FOLDER_IMPORT_FAILED");
        if (Interlocked.Exchange(ref _folderImportBusy, 1) != 0)
            throw new DocumentFileOperationException("正在导入文件夹，请等候本次操作完成。", "DOCUMENT_FOLDER_IMPORT_FAILED");
        try
        {
            _folderImports.RemoveAll(item => item.Workspace != binding.WorkspaceId || item.Epoch != binding.SessionEpoch);
            var progress = _folderImports.Find(item => string.Equals(item.Source, root.FullName, StringComparison.OrdinalIgnoreCase)
                && string.Equals(item.Destination, destinationFolder, StringComparison.OrdinalIgnoreCase));
            if (progress is null)
            {
                progress = new FolderImport(binding.WorkspaceId, binding.SessionEpoch, root.FullName, destinationFolder);
                _folderImports.Add(progress);
            }
            string? changed = null;
            DocumentFileOperationException? missingFailure = null;
            // A lost reply may be the last reference to a source that was moved
            // before retry. Ask the authority for its original receipt without
            // authorizing another read of the old path.
            foreach (var missing in progress.Items.Values.Where(item =>
                item.Sent && !item.Confirmed && !item.Directory && !File.Exists(item.Source)).ToArray())
            {
                WorkspaceDocumentImportResult result;
                try
                {
                    result = await ImportFromHostPathAsync(binding, missing.Source, cancellationToken, missing.RelativePath, missing, onlyReceipt: true).ConfigureAwait(false);
                }
                catch (DocumentFileOperationException error) when (error.Code == "DOCUMENT_SOURCE_INVALID")
                {
                    missingFailure ??= new DocumentFileOperationException($"未导入「{missing.RelativePath}」：源文件已移动或删除。其余项目已保留。", error.Code);
                    continue;
                }
                missing.Confirmed = true;
                yield return result;
            }
            foreach (FileSystemInfo child in EnumerateFolderItems(root, cancellationToken))
            {
                var current = RequireWritableBinding();
                if (current.WorkspaceId != binding.WorkspaceId || current.SessionEpoch != binding.SessionEpoch)
                    throw new DocumentFileOperationException("工作区会话已切换。", "DOCUMENT_SESSION_STALE");
                string relative = InFolder(destinationFolder, Path.GetRelativePath(root.Parent.FullName, child.FullName).Replace('\\', '/'));
                bool directory = child is DirectoryInfo;
                string target = ResolveWorkspacePath(binding.Root, relative);
                bool found = progress.Items.TryGetValue(relative, out var item);
                if (directory && !found && IsSafeMaterializedPath(binding.Root, target) && Directory.Exists(target)
                    && progress.Items.Values.Any(entry => entry.Confirmed && entry.RelativePath.StartsWith(relative + "/", StringComparison.OrdinalIgnoreCase)))
                    continue;
                if (item is null)
                {
                    item = new ImportItem(relative, child.FullName, directory);
                    progress.Items.Add(relative, item);
                }
                if (item.Directory != directory)
                {
                    changed ??= relative;
                    continue;
                }
                if (item.Confirmed)
                {
                    // Empty folders are logical catalog entries. The successful organize receipt
                    // confirms this item even when there is no directory under files/.
                    if (!directory && !await MatchesImportedFileAsync(binding, child.FullName, relative, cancellationToken).ConfigureAwait(false))
                        changed ??= relative;
                    continue;
                }

                bool replayExistingFile = found && !directory && File.Exists(target);
                var result = directory
                    ? await CreateEmptyFolderAsync(binding, relative, cancellationToken, item.OperationId).ConfigureAwait(false)
                    : await ImportFromHostPathAsync(binding, child.FullName, cancellationToken, relative, item).ConfigureAwait(false);
                item.Confirmed = true;
                if (replayExistingFile && !await MatchesImportedFileAsync(binding, child.FullName, relative, cancellationToken).ConfigureAwait(false))
                    changed ??= relative;
                yield return result;
            }
            if (changed is not null) throw ChangedImport(changed);
            if (missingFailure is not null) throw missingFailure;
            _folderImports.Remove(progress);
        }
        finally { Volatile.Write(ref _folderImportBusy, 0); }
    }

    private static IEnumerable<FileSystemInfo> EnumerateFolderItems(DirectoryInfo root, CancellationToken cancellationToken)
    {
        var pending = new Stack<DirectoryInfo>();
        pending.Push(root);
        while (pending.TryPop(out var current))
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (current.Attributes.HasFlag(FileAttributes.ReparsePoint))
                throw new DocumentFileOperationException("文件夹中含有链接，导入已停止。", "DOCUMENT_FOLDER_IMPORT_FAILED");
            bool empty = true;
            foreach (var child in current.EnumerateFileSystemInfos())
            {
                cancellationToken.ThrowIfCancellationRequested();
                empty = false;
                if (child.Attributes.HasFlag(FileAttributes.ReparsePoint))
                    throw new DocumentFileOperationException("文件夹中含有链接，导入已停止。", "DOCUMENT_FOLDER_IMPORT_FAILED");
                if (child is DirectoryInfo directory) pending.Push(directory);
                else yield return child;
            }
            if (empty) yield return current;
        }
    }

    private static DocumentFileOperationException ChangedImport(string relative) =>
        new($"此前导入的「{relative}」已发生变化。已保留工作区内容，请核对后添加文件版本，或选择其他目标文件夹。", "DOCUMENT_IMPORT_CONTENT_CHANGED");

    private static async Task<bool> MatchesImportedFileAsync(WorkspaceDocumentBinding binding,
        string source, string relative, CancellationToken token)
    {
        string target = ResolveWorkspacePath(binding.Root, relative);
        if (!IsSafeMaterializedPath(binding.Root, target) || !File.Exists(target)) return false;
        const int blockSize = 32768;
        using var original = new FileStream(ValidateSourceFile(source), FileMode.Open, FileAccess.Read, FileShare.Read, blockSize, true);
        using var imported = new FileStream(target, FileMode.Open, FileAccess.Read, FileShare.Read, blockSize, true);
        if (original.Length != imported.Length) return false;
        byte[] left = new byte[blockSize], right = new byte[blockSize];
        long remaining = original.Length;
        while (remaining > 0)
        {
            int count = (int)Math.Min(blockSize, remaining);
            await original.ReadExactlyAsync(left.AsMemory(0, count), token).ConfigureAwait(false);
            await imported.ReadExactlyAsync(right.AsMemory(0, count), token).ConfigureAwait(false);
            if (!left.AsSpan(0, count).SequenceEqual(right.AsSpan(0, count))) return false;
            remaining -= count;
        }
        return true;
    }

    private static string InFolder(string folder, string name)
        => string.IsNullOrEmpty(folder) ? name : $"{folder}/{name}";

    private async Task<WorkspaceDocumentImportResult> CreateEmptyFolderAsync(WorkspaceDocumentBinding binding, string folder, CancellationToken cancellationToken, Guid operationId)
    {
        _ = ResolveWorkspacePath(binding.Root, folder);
        using var lease = CaptureEpochLease(binding, operationId);
        using var linked = LinkCancellation(lease, cancellationToken);
        var result = await binding.Gateway.ForwardAsync($"desktop-folder-{operationId:N}", "fileHistory.organize",
            CreateWire(binding, operationId, lease), JsonSerializer.SerializeToElement(new { folder, entries = Array.Empty<object>() }),
            null, linked?.Token ?? cancellationToken).ConfigureAwait(false);
        RequireCurrentLease(lease);
        if (result.Error is not null)
            throw new DocumentFileOperationException("无法创建目标文件夹，请检查是否已有同名文件。", "DOCUMENT_FOLDER_IMPORT_FAILED");
        return new WorkspaceDocumentImportResult(binding.WorkspaceId, folder);
    }

    public Task<WorkspaceDocumentImportResult> ImportFromHostPathAsync(
        string sourcePath,
        CancellationToken cancellationToken, string destinationFolder = "")
        => ImportFromHostPathAsync(
            RequireWritableBinding(),
            sourcePath,
            cancellationToken, InFolder(destinationFolder, Path.GetFileName(sourcePath)));

    public async Task<WorkspaceDocumentRelinkResult?> RelinkFromPickerAsync(
        string handle,
        CancellationToken cancellationToken)
    {
        WorkspaceDocumentBinding binding = RequireWritableBinding();
        DocumentCapabilityDescriptor descriptor = Resolve(
            handle,
            "relink",
            binding);
        string? source = await _filePicker.PickFileAsync(
            DocumentFilePickPurpose.RelinkMissing,
            Path.GetFileName(descriptor.RelativePath),
            cancellationToken).ConfigureAwait(false);
        if (string.IsNullOrWhiteSpace(source))
            return null;
        if (descriptor.EffectiveRevisionId is null)
            throw new DocumentFileOperationException(
                "文档没有可重关联的有效版本，请刷新文件列表。",
                "DOCUMENT_RELINK_INVALID");
        FileDocumentV2 document = await ForwardFileMutationAsync(
            binding,
            RelinkDocumentMethod,
            source,
            "file-relink",
            new
            {
                documentId = descriptor.DocumentId.ToString("D"),
                expectedEffectiveRevisionId =
                    descriptor.EffectiveRevisionId.Value.ToString("D"),
            },
            cancellationToken).ConfigureAwait(false);
        if (document.DocumentId != descriptor.DocumentId ||
            document.RelativePath != descriptor.RelativePath)
            throw InvalidMutationResult();
        return new WorkspaceDocumentRelinkResult(
            document.DocumentId,
            document.WorkspaceId,
            Path.GetFileName(document.RelativePath));
    }

    public void RotateCapabilityEpoch()
    {
        Pane?.Close();
        CloseDiffSessions();
        _pluginDiffCoordinator?.CloseAllSessions();
        _capabilities.RotateEpoch();
    }

    internal bool MatchesScope(WorkspaceWireScope? scope)
    {
        if (_disposed || scope is null || scope.Scope != "workspace")
            return false;
        WorkspaceDocumentBinding? binding = _bindingProvider();
        return binding is not null
            && binding.WorkspaceId == scope.WorkspaceId
            && binding.SessionEpoch == scope.SessionEpoch;
    }

    public void Dispose()
    {
        if (_disposed)
            return;
        _disposed = true;
        _capabilities.RotateEpoch();
        Pane?.Dispose();
        _preview.Dispose();
        _diffArtifacts?.Dispose();
    }

    private async Task<JsonElement> ReadDocumentPageAsync<T>(
        WorkspaceDocumentBinding binding,
        string method,
        T query,
        CancellationToken cancellationToken)
    {
        if (!binding.RpcMethods.Contains(method, StringComparer.Ordinal))
            throw new DocumentFileOperationException(
                "当前 Sidecar 未提供文档列表能力。",
                "DOCUMENT_LIST_UNAVAILABLE");

        string requestId = $"desktop-documents-{Guid.NewGuid():N}";
        Guid operationId = Guid.NewGuid();
        using WorkspaceRequestEpochLease? lease = CaptureEpochLease(
            binding,
            operationId);
        using CancellationTokenSource? linkedCancellation = LinkCancellation(
            lease,
            cancellationToken);
        JsonElement wire = CreateWire(binding, operationId, lease);
        JsonElement parameters = JsonSerializer.SerializeToElement(query);
        WorkspaceV2ForwardResult response = await binding.Gateway.ForwardAsync(
            requestId,
            method,
            wire,
            parameters,
            pathGrant: null,
            linkedCancellation?.Token ?? cancellationToken).ConfigureAwait(false);
        RequireCurrentLease(lease);
        if (response.Error is not null)
            throw new DocumentFileOperationException(
                "Sidecar 未能读取文档列表。",
                response.Error.Code);
        return response.Result ?? throw InvalidList();
    }

    private static string ReadListKey(JsonElement value)
        => value.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(value.GetString())
            ? value.GetString()! : throw InvalidList();

    private WorkspaceDocumentBinding RequireRecordBinding(WorkspaceWireScope? scope)
    {
        WorkspaceDocumentBinding binding = RequireBinding();
        if (scope?.Scope != "workspace" || scope.WorkspaceId != binding.WorkspaceId ||
            scope.SessionEpoch != binding.SessionEpoch)
            throw new DocumentFileOperationException("工作区会话已切换。", "DOCUMENT_SESSION_STALE");
        return binding;
    }

    internal async Task<JsonElement> ReadRecordSelectionVersionAsync(
        DocumentRecordScopeInput query,
        WorkspaceWireScope? scope,
        CancellationToken cancellationToken)
    {
        JsonElement result = await ReadDocumentPageAsync(RequireRecordBinding(scope),
            "fileHistory.readRecordSelectionVersion", query, cancellationToken).ConfigureAwait(false);
        RequireExactProperties(result, "tableId", "version");
        if (ReadListKey(result.GetProperty("tableId")) != query.TableId)
            throw InvalidList();
        _ = ReadListKey(result.GetProperty("version"));
        return result;
    }

    internal async Task<JsonElement> ReadUnlinkedRecordsAsync(
        UnlinkedRecordQuery query,
        WorkspaceWireScope? scope,
        CancellationToken cancellationToken)
    {
        JsonElement result = await ReadDocumentPageAsync(RequireRecordBinding(scope),
            "fileHistory.queryUnlinkedRecords", query, cancellationToken).ConfigureAwait(false);
        RequireExactProperties(result, "tableId", "offset", "matchedRecords", "linkedRecords", "version", "items");
        long Count(string name)
        {
            JsonElement value = result.GetProperty(name);
            return value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out long count)
                && count is >= 0 and <= 9_007_199_254_740_991 ? count : throw InvalidList();
        }
        static bool ValidLabel(JsonElement value, bool requested)
            => value.ValueKind == JsonValueKind.Null || (requested && value.ValueKind == JsonValueKind.String);

        long matched = Count("matchedRecords");
        long linked = Count("linkedRecords");
        JsonElement rows = result.GetProperty("items");
        if (ReadListKey(result.GetProperty("tableId")) != query.RecordScope.TableId ||
            Count("offset") != query.Offset || linked > matched ||
            rows.ValueKind != JsonValueKind.Array ||
            rows.GetArrayLength() != Math.Clamp(matched - linked - query.Offset, 0, query.Limit))
            throw InvalidList();
        _ = ReadListKey(result.GetProperty("version"));
        var ids = new HashSet<string>(StringComparer.Ordinal);
        foreach (JsonElement row in rows.EnumerateArray())
        {
            RequireExactProperties(row, "recordId", "title", "summary");
            if (!ids.Add(ReadListKey(row.GetProperty("recordId"))) ||
                !ValidLabel(row.GetProperty("title"), query.LabelFields.Count > 0) ||
                !ValidLabel(row.GetProperty("summary"), query.LabelFields.Count > 1))
                throw InvalidList();
        }
        return result;
    }

    private async Task<DocumentQueryPage> ReadDocumentsAsync(
        WorkspaceDocumentBinding binding,
        DocumentQueryInput query,
        CancellationToken cancellationToken)
    {
        bool scoped = query.RecordScope is not null;
        string method = scoped ? QueryRecordDocumentsMethod : QueryDocumentsMethod;
        JsonElement result = await ReadDocumentPageAsync(
            binding, method, query, cancellationToken).ConfigureAwait(false);
        if (scoped)
            RequireExactProperties(result, "documents", "nextCursor", "topologyRevision", "recordSummary");
        else
            RequireExactProperties(result, "documents", "nextCursor", "topologyRevision");
        JsonElement source = result.GetProperty("documents");
        if (source.ValueKind != JsonValueKind.Array || source.GetArrayLength() > 500 ||
            result.GetProperty("topologyRevision").ValueKind != JsonValueKind.Number ||
            !result.GetProperty("topologyRevision").TryGetUInt64(out ulong topologyRevision))
            throw InvalidList();

        DocumentRecordSummary? summary = scoped
            ? ReadRecordSummary(result.GetProperty("recordSummary"), source.GetArrayLength())
            : null;
        var documents = new List<FileDocumentSummaryV2>(source.GetArrayLength());
        foreach (JsonElement item in source.EnumerateArray())
        {
            FileDocumentSummaryV2 document;
            try
            {
                document = WorkspaceV2Json.DeserializeStrict<FileDocumentSummaryV2>(
                    item.GetRawText());
            }
            catch (JsonException)
            {
                throw InvalidList();
            }
            _ = ResolveWorkspacePath(binding.Root, document.RelativePath);
            documents.Add(document);
        }
        JsonElement cursorValue = result.GetProperty("nextCursor");
        string? nextCursor = cursorValue.ValueKind switch
        {
            JsonValueKind.Null => null,
            JsonValueKind.String => cursorValue.GetString(),
            _ => throw InvalidList(),
        };
        return new DocumentQueryPage(documents, nextCursor, topologyRevision, summary);
    }

    private static DocumentRecordSummary ReadRecordSummary(JsonElement value, int pageSize)
    {
        RequireExactProperties(value, "matchedRecords", "linkedRecords", "documentCount", "version");
        ulong Count(string name)
        {
            JsonElement property = value.GetProperty(name);
            return property.ValueKind == JsonValueKind.Number && property.TryGetUInt64(out ulong count)
                ? count
                : throw InvalidList();
        }

        ulong matched = Count("matchedRecords");
        ulong linked = Count("linkedRecords");
        ulong documents = Count("documentCount");
        // The summary covers the whole table scope, before file filters and pagination.
        if (linked > matched || (linked == 0) != (documents == 0) || (ulong)pageSize > documents)
            throw InvalidList();
        return new DocumentRecordSummary(matched, linked, documents, ReadListKey(value.GetProperty("version")));
    }

    private DocumentBridgeEntry CreateEntry(
        WorkspaceDocumentBinding binding,
        FileDocumentSummaryV2 document)
    {
        string fullPath = ResolveWorkspacePath(
            binding.Root,
            document.RelativePath);
        bool active = document.Status == FileDocumentStatus.Active;
        bool available = active && File.Exists(fullPath) &&
            IsSafeMaterializedPath(binding.Root, fullPath);
        var granted = new List<string> { "history" };
        if (active && _diffCoordinator is not null &&
            binding.RpcMethods.Contains(
                MaterializeDiffPairMethod,
                StringComparer.Ordinal) &&
            binding.RpcMethods.Contains(
                AssertEffectiveRevisionMethod,
                StringComparer.Ordinal))
        {
            granted.Add("diff");
        }
        string previewKind = "none";
        if (available)
        {
            granted.AddRange(["open", "reveal", "dragOut", "inlinePreview"]);
            if (binding.Writable)
                granted.Add("unlink");
            if (_preview.CanPreview(fullPath))
            {
                granted.Add("preview");
                previewKind = "system";
            }
        }
        else if (active && binding.Writable)
        {
            granted.Add("relink");
        }
        string handle = _capabilities.Issue(
            binding.WorkspaceId,
            binding.SessionEpoch,
            document.DocumentId,
            document.RelativePath,
            document.EffectiveRevisionId,
            granted);
        string? currentRevision = document.FormalVersion is { } version ? $"V{version}"
            : document.RevisionOrdinal is > 0 ? $"r{document.RevisionOrdinal}"
            : document.LocalSequence is > 0 ? $"p{document.LocalSequence}" : null;
        return new DocumentBridgeEntry(
            document.DocumentId.ToString("D"),
            handle,
            document.RelativePath,
            document.DisplayName,
            document.Extension,
            document.MimeType,
            document.SizeBytes,
            document.EffectiveRevisionCreatedAt,
            document.FormalVersion,
            document.Status.ToString().ToLowerInvariant(),
            available ? "available" : "missing",
            previewKind,
            currentRevision,
            document.EffectiveRevisionId.ToString("D"),
            "workspace",
            granted);
    }

    private async Task<WorkspaceDocumentImportResult> ImportFromHostPathAsync(
        WorkspaceDocumentBinding binding,
        string sourcePath,
        CancellationToken cancellationToken,
        string? relativePath = null, ImportItem? intent = null, bool onlyReceipt = false)
    {
        DocumentFileOperationException? unavailable = null;
        try
        {
            if (onlyReceipt) throw new DocumentFileOperationException("原先选择的文件已移动或删除。", "DOCUMENT_SOURCE_INVALID");
            _ = ValidateSourceFile(sourcePath);
            if (new FileInfo(sourcePath).Length > 512L * 1024 * 1024)
                throw new DocumentFileOperationException("单个文件最多可导入 512 MiB。请选择较小的文件。", "DOCUMENT_SOURCE_TOO_LARGE");
        }
        catch (DocumentFileOperationException failure) when (intent?.Sent == true)
        {
            unavailable = failure;
        }
        string relative = relativePath ?? Path.GetFileName(sourcePath);
        _ = ResolveWorkspacePath(binding.Root, relative);
        if (string.IsNullOrWhiteSpace(relative) ||
            relative is "." or "..")
            throw new DocumentFileOperationException(
                "文件名无效。",
                "DOCUMENT_SOURCE_INVALID");
        FileDocumentV2 document = await ForwardFileMutationAsync(
            binding,
            ImportDocumentMethod,
            sourcePath,
            "file-import",
            new
            {
                relativePath = relative,
                mimeType = MimeTypeFor(sourcePath) ?? "application/octet-stream",
            },
            cancellationToken, intent, unavailable).ConfigureAwait(false);
        return new WorkspaceDocumentImportResult(
            document.WorkspaceId,
            document.RelativePath);
    }

    private async Task<FileDocumentV2> ForwardFileMutationAsync(
        WorkspaceDocumentBinding binding,
        string method,
        string sourcePath,
        string purpose,
        object parametersWithoutGrant,
        CancellationToken cancellationToken, ImportItem? intent = null, DocumentFileOperationException? unavailable = null)
    {
        if (!binding.RpcMethods.Contains(method, StringComparer.Ordinal))
            throw new DocumentFileOperationException(
                "当前 Sidecar 未提供所需的文件写入能力。",
                "DOCUMENT_MUTATION_UNAVAILABLE");
        string? source = unavailable is null ? ValidateSourceFile(sourcePath) : null;
        Guid operationId = intent?.OperationId ?? Guid.NewGuid();
        string grantId = intent?.GrantId ?? $"host-path-grant://{Guid.NewGuid():D}";
        using JsonDocument parametersDocument = JsonDocument.Parse(
            JsonSerializer.Serialize(parametersWithoutGrant));
        var parameterMap = parametersDocument.RootElement.EnumerateObject()
            .ToDictionary(
                property => property.Name,
                property => property.Value.Clone(),
                StringComparer.Ordinal);
        parameterMap.Add(
            "pathGrant",
            JsonSerializer.SerializeToElement(grantId));
        JsonElement parameters = JsonSerializer.SerializeToElement(parameterMap);
        using WorkspaceRequestEpochLease? lease = CaptureEpochLease(
            binding,
            operationId);
        using CancellationTokenSource? linkedCancellation = LinkCancellation(
            lease,
            cancellationToken);
        JsonElement wire = CreateWire(binding, operationId, lease);
        if (intent is not null) intent.Sent = true;
        WorkspaceV2ForwardResult response = await binding.Gateway.ForwardAsync(
            $"desktop-file-{operationId:N}",
            method,
            wire,
            parameters,
            source is null ? null : new WorkspaceSidecarPathGrant(
                grantId,
                method,
                operationId,
                purpose,
                source),
            linkedCancellation?.Token ?? cancellationToken).ConfigureAwait(false);
        RequireCurrentLease(lease);
        if (response.Error?.Code == "workspace.path_grant_required" && unavailable is not null)
            throw unavailable;
        if (response.Error is not null)
            throw new DocumentFileOperationException(
                "Sidecar 未能完成文件写入。",
                response.Error.Code);
        try
        {
            FileDocumentV2 document =
                WorkspaceV2Json.DeserializeStrict<FileDocumentV2>(
                    response.Result?.GetRawText()
                    ?? throw InvalidMutationResult());
            if (document.WorkspaceId != binding.WorkspaceId ||
                document.Status != FileDocumentStatus.Active)
                throw InvalidMutationResult();
            _ = ResolveWorkspacePath(binding.Root, document.RelativePath);
            return document;
        }
        catch (JsonException)
        {
            throw InvalidMutationResult();
        }
    }

    private JsonElement CreateWire(
        WorkspaceDocumentBinding binding,
        Guid operationId,
        WorkspaceRequestEpochLease? lease)
    {
        WorkspaceWireScope? scope = lease?.Scope;
        return JsonSerializer.SerializeToElement(
            new
            {
                scope = "workspace",
                operationId = (scope?.OperationId ?? operationId).ToString("D"),
                sequence = scope?.Sequence ?? checked(
                    (ulong)Interlocked.Increment(ref _sequence)),
                workspaceId = (scope?.WorkspaceId ?? binding.WorkspaceId).ToString("D"),
                sessionEpoch = scope?.SessionEpoch ?? binding.SessionEpoch,
            });
    }

    private WorkspaceRequestEpochLease? CaptureEpochLease(
        WorkspaceDocumentBinding binding,
        Guid operationId)
    {
        if (_epochLeaseSource is null)
            return null;
        if (!_epochLeaseSource.TryCaptureHost(
                binding.WorkspaceId,
                binding.SessionEpoch,
                operationId,
                out WorkspaceRequestEpochLease? lease) ||
            lease is null)
            throw new DocumentFileOperationException(
                "工作区会话已切换，请刷新后重试。",
                "DOCUMENT_SESSION_STALE");
        return lease;
    }

    private static CancellationTokenSource? LinkCancellation(
        WorkspaceRequestEpochLease? lease,
        CancellationToken cancellationToken)
        => lease is null
            ? null
            : CancellationTokenSource.CreateLinkedTokenSource(
                cancellationToken,
                lease.CancellationToken);

    private void RequireCurrentLease(WorkspaceRequestEpochLease? lease)
    {
        if (lease is not null && !_epochLeaseSource!.IsCurrent(lease))
            throw new DocumentFileOperationException(
                "工作区会话已切换，请刷新后重试。",
                "DOCUMENT_SESSION_STALE");
    }

    private string ResolveExisting(string handle, string capability)
    {
        WorkspaceDocumentBinding binding = RequireBinding();
        DocumentCapabilityDescriptor descriptor = Resolve(
            handle,
            capability,
            binding);
        string path = ResolveWorkspacePath(binding.Root, descriptor.RelativePath);
        if (!File.Exists(path) ||
            !IsSafeMaterializedPath(binding.Root, path))
            throw new DocumentFileOperationException(
                "文件不存在或已不安全，请刷新文件列表。",
                "DOCUMENT_MISSING");
        return path;
    }

    private DocumentCapabilityDescriptor Resolve(
        string handle,
        string capability,
        WorkspaceDocumentBinding binding)
        => _capabilities.Resolve(
            handle,
            capability,
            binding.WorkspaceId,
            binding.SessionEpoch);

    private WorkspaceDocumentBinding RequireBinding()
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        WorkspaceDocumentBinding? binding = _bindingProvider();
        if (binding is null ||
            binding.WorkspaceId == Guid.Empty ||
            binding.SessionEpoch == 0)
            throw new DocumentFileOperationException(
                "文档工作区尚未连接。",
                "DOCUMENT_WORKSPACE_UNAVAILABLE");
        return binding;
    }

    private WorkspaceDocumentBinding RequireWritableBinding()
    {
        WorkspaceDocumentBinding binding = RequireBinding();
        if (!binding.Writable)
            throw new DocumentFileOperationException(
                "当前工作区为只读，不能修改文件。",
                "workspace.read_only");
        return binding;
    }

    internal static string ResolveWorkspacePath(
        string root,
        string relativePath)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(root);
        ArgumentException.ThrowIfNullOrWhiteSpace(relativePath);
        if (Path.IsPathRooted(relativePath))
            throw InvalidList();
        string normalizedRoot = Path.GetFullPath(
            Path.Combine(root, "files"));
        string fullPath = Path.GetFullPath(
            Path.Combine(normalizedRoot, relativePath));
        string prefix = normalizedRoot.TrimEnd(
            Path.DirectorySeparatorChar,
            Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
        string canonical = relativePath.Replace('\\', '/');
        if (!fullPath.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ||
            canonical.StartsWith("/", StringComparison.Ordinal) ||
            canonical.Split('/').Any(part =>
                string.IsNullOrWhiteSpace(part) || part is "." or ".."))
            throw InvalidList();
        return fullPath;
    }

    private static string ValidateSourceFile(string sourcePath)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(sourcePath);
        string source = Path.GetFullPath(sourcePath);
        if (!File.Exists(source) || IsReparsePoint(source))
            throw new DocumentFileOperationException(
                "选择的文件不存在或不安全。",
                "DOCUMENT_SOURCE_INVALID");
        return source;
    }

    private static bool IsSafeMaterializedPath(
        string workspaceRoot,
        string fullPath)
    {
        try
        {
            string filesRoot = Path.GetFullPath(
                Path.Combine(workspaceRoot, "files"));
            if (!Directory.Exists(filesRoot))
                return false;
            string candidate = Path.GetFullPath(fullPath);
            if (IsReparsePoint(filesRoot))
                return false;
            string relative = Path.GetRelativePath(filesRoot, candidate);
            string cursor = filesRoot;
            foreach (string part in relative.Split(
                         [Path.DirectorySeparatorChar,
                          Path.AltDirectorySeparatorChar],
                         StringSplitOptions.RemoveEmptyEntries))
            {
                cursor = Path.Combine(cursor, part);
                if ((File.Exists(cursor) || Directory.Exists(cursor))
                    && IsReparsePoint(cursor))
                {
                    return false;
                }
            }
            return true;
        }
        catch (Exception exception) when (
            exception is IOException or
                UnauthorizedAccessException)
        {
            return false;
        }
    }

    private static bool IsReparsePoint(string path)
        => File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint);

    internal sealed class RevisionCopyFormat
    {
        // Shell allowlist independent of future import types. First matching suffix is canonical.
        private static readonly string[] Extensions =
            [".pdf", ".docx", ".xlsx", ".pptx", ".txt", ".csv", ".png", ".jpg", ".jpeg", ".md", ".json"];
        private readonly string _current;
        private readonly bool _requireEffective;

        internal RevisionCopyFormat(string relativePath, bool requireEffective)
        {
            _current = Path.GetExtension(relativePath).ToLowerInvariant();
            if (!Extensions.Contains(_current, StringComparer.Ordinal)) throw Unsupported();
            _requireEffective = requireEffective;
        }

        internal string ExtensionFor(string historicalMimeType)
        {
            string mime = historicalMimeType.Split(';', 2)[0].Trim().ToLowerInvariant();
            // A mutable filename cannot establish a format for an untyped object.
            if (_requireEffective)
                return MimeTypeForExtension(_current) == mime ? _current : throw Unsupported();

            // A pin survives a rename or a change of format in a later revision.
            return Array.Find(Extensions, extension => MimeTypeForExtension(extension) == mime) ?? throw Unsupported();
        }


        private static DocumentFileOperationException Unsupported()
            => new("不支持此文件类型。", "DOCUMENT_REVISION_TYPE_UNSUPPORTED");
    }

    private static string? MimeTypeFor(string path)
        => MimeTypeForExtension(Path.GetExtension(path).ToLowerInvariant());

    private static string? MimeTypeForExtension(string extension)
        => extension switch
        {
            ".md" => "text/markdown",
            ".json" => "application/json",
            ".pdf" => "application/pdf",
            ".docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            ".xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            ".pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            ".txt" => "text/plain",
            ".csv" => "text/csv",
            ".png" => "image/png",
            ".jpg" or ".jpeg" => "image/jpeg",
            _ => null,
        };

    private static void RequireExactProperties(
        JsonElement value,
        params string[] expected)
    {
        if (value.ValueKind != JsonValueKind.Object)
            throw InvalidList();
        string[] actual = value.EnumerateObject()
            .Select(property => property.Name)
            .Order(StringComparer.Ordinal)
            .ToArray();
        if (!actual.SequenceEqual(
                expected.Order(StringComparer.Ordinal),
                StringComparer.Ordinal))
            throw InvalidList();
    }

    private static DocumentFileOperationException InvalidList()
        => new(
            "Sidecar 返回了无效的文档列表。",
            "DOCUMENT_LIST_INVALID");

    private static DocumentFileOperationException InvalidMutationResult()
        => new(
            "Sidecar 返回了无效的文件写入结果。",
            "DOCUMENT_MUTATION_INVALID");
}

public sealed record WorkspaceDocumentBinding(
    Guid WorkspaceId,
    ulong SessionEpoch,
    bool Writable,
    string Root,
    WorkspaceV2HttpGateway Gateway,
    IReadOnlyCollection<string> RpcMethods)
{
    internal string? ReplicaRoot { get; init; }
    internal WorkspaceSessionPhase Phase { get; init; } = WorkspaceSessionPhase.Idle;
}

public sealed record WorkspaceDocumentImportResult(
    Guid WorkspaceId,
    string RelativePath);

public sealed record WorkspaceDocumentRelinkResult(
    Guid DocumentId,
    Guid WorkspaceId,
    string DisplayName);

public sealed record DocumentBridgeEntry(
    string DocumentId,
    string EntryHandle,
    string RelativePath,
    string DisplayName,
    string Extension,
    string MimeType,
    ulong SizeBytes,
    DateTimeOffset EffectiveRevisionCreatedAt,
    ulong? FormalVersion,
    string Status,
    string Availability,
    string PreviewKind,
    string? CurrentRevision,
    string? EffectiveRevisionId,
    string LinkType,
    IReadOnlyList<string> Capabilities);

public sealed record DocumentListPayload(
    string? Collection,
    string? ItemId,
    IReadOnlyList<DocumentBridgeEntry> Entries,
    string? NextCursor,
    ulong TopologyRevision,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    DocumentRecordSummary? RecordSummary = null);

public sealed record DocumentRecordSummary(
    ulong MatchedRecords,
    ulong LinkedRecords,
    ulong DocumentCount,
    string Version);

internal sealed record DocumentQueryPage(
    IReadOnlyList<FileDocumentSummaryV2> Documents,
    string? NextCursor,
    ulong TopologyRevision,
    DocumentRecordSummary? RecordSummary);

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record DocumentFilterInput
{
    [JsonPropertyName("field")]
    public required string Field { get; init; }

    [JsonPropertyName("operator")]
    public required string Operator { get; init; }

    [JsonPropertyName("value")]
    public required JsonElement Value { get; init; }
}

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record DocumentSortInput
{
    [JsonPropertyName("field")]
    public required string Field { get; init; }

    [JsonPropertyName("direction")]
    public required string Direction { get; init; }
}

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record DocumentRecordScopeInput
{
    [JsonPropertyName("tableId")]
    public required string TableId { get; init; }

    [JsonPropertyName("keyword")]
    public required string Keyword { get; init; }

    // Preserve recursive expressions and typed values for the Sidecar table query compiler.
    [JsonPropertyName("filters")]
    public required IReadOnlyList<JsonElement> Filters { get; init; }

    public bool IsValid()
        => !string.IsNullOrWhiteSpace(TableId) && Keyword is not null && Filters is not null
            && Filters.All(filter => filter.ValueKind == JsonValueKind.Object);
}

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
internal sealed record UnlinkedRecordQuery
{
    [JsonPropertyName("recordScope")]
    public required DocumentRecordScopeInput RecordScope { get; init; }

    [JsonPropertyName("labelFields")]
    public required IReadOnlyList<string> LabelFields { get; init; }

    [JsonPropertyName("offset")]
    public required int Offset { get; init; }

    [JsonPropertyName("limit")]
    public required int Limit { get; init; }

    public bool IsValid()
        => RecordScope?.IsValid() == true && Offset >= 0 && Limit is >= 1 and <= 100 &&
            LabelFields is { Count: <= 2 } && !LabelFields.Any(string.IsNullOrWhiteSpace) &&
            LabelFields.Distinct(StringComparer.Ordinal).Count() == LabelFields.Count;
}

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record DocumentQueryInput
{
    [JsonPropertyName("folder")]
    public string? Folder { get; init; }

    [JsonPropertyName("referenceState")]
    public string? ReferenceState
    {
        get;
        init => field = value is not null && RecordScope is not null ? throw new JsonException() : value;
    }

    [JsonPropertyName("recordScope"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public DocumentRecordScopeInput? RecordScope
    {
        get;
        init
        {
            if (value is null || ReferenceState is not null || !value.IsValid())
                throw new JsonException();
            field = value;
        }
    }

    public static DocumentQueryInput Default { get; } = new()
    {
        Logic = "and",
        Filters =
        [
            new DocumentFilterInput
            {
                Field = "status",
                Operator = "eq",
                Value = JsonSerializer.SerializeToElement("active"),
            },
        ],
        Sort =
        [
            new DocumentSortInput
            {
                Field = "effectiveRevisionCreatedAt",
                Direction = "desc",
            },
        ],
        Limit = 100,
        Cursor = null,
    };

    [JsonPropertyName("logic")]
    public required string Logic { get; init; }

    [JsonPropertyName("filters")]
    public required IReadOnlyList<DocumentFilterInput> Filters { get; init; }

    [JsonPropertyName("sort")]
    public required IReadOnlyList<DocumentSortInput> Sort { get; init; }

    [JsonPropertyName("limit")]
    public required int Limit { get; init; }

    [JsonPropertyName("cursor")]
    public required string? Cursor { get; init; }
}
