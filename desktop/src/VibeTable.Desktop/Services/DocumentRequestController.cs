using System.Text.Json;
using VibeTable.Contracts;

namespace VibeTable.Desktop.Services;

/// <summary>
/// The document commands required by the renderer request state machine.
/// <see cref="WorkspaceDocumentOsAdapter"/> is the production adapter; tests
/// use an in-memory adapter at the same seam.
/// </summary>
public interface IWorkspaceDocumentCommands
{
    Task<WorkspaceDocumentImportResult?> ImportFromPickerAsync(
        CancellationToken cancellationToken, string destinationFolder = "");

    IAsyncEnumerable<WorkspaceDocumentImportResult> ImportFolderFromPickerAsync(CancellationToken cancellationToken, string destinationFolder = "");

    Task<WorkspaceDocumentImportResult> ImportFromHostPathAsync(
        string sourcePath,
        CancellationToken cancellationToken, string destinationFolder = "");

    Task<WorkspaceDocumentRelinkResult?> RelinkFromPickerAsync(
        string handle,
        CancellationToken cancellationToken);

    string ResolveDragOutPath(string handle);
}

/// <summary>
/// Owns the complete renderer-to-host FileDocument command lifecycle behind
/// one closed interface. The WPF composition root supplies the current
/// workspace adapter, native drop objects, session cancellation, and the
/// actual Windows drag gesture; it owns none of the validation or result
/// state machine.
/// </summary>
public sealed class DocumentRequestController
{
    private const int MaxExternalDropFiles = 100;

    private readonly IWebReplySink _reply;
    private readonly Func<IWorkspaceDocumentCommands?> _workspace;
    private readonly Func<IReadOnlyList<string>> _nativePaths;
    private readonly Action<string> _dragOut;
    private readonly Func<Action, CancellationToken, Task> _dispatch;
    private readonly Func<CancellationToken> _sessionToken;

    public DocumentRequestController(
        IWebReplySink reply,
        Func<IWorkspaceDocumentCommands?> workspace,
        Func<IReadOnlyList<string>> nativePaths,
        Action<string> dragOut,
        Func<Action, CancellationToken, Task> dispatch,
        Func<CancellationToken>? sessionToken = null)
    {
        _reply = reply ?? throw new ArgumentNullException(nameof(reply));
        _workspace = workspace ?? throw new ArgumentNullException(nameof(workspace));
        _nativePaths = nativePaths ?? throw new ArgumentNullException(nameof(nativePaths));
        _dragOut = dragOut ?? throw new ArgumentNullException(nameof(dragOut));
        _dispatch = dispatch ?? throw new ArgumentNullException(nameof(dispatch));
        _sessionToken = sessionToken ?? (() => CancellationToken.None);
    }

    public static bool Handles(string requestType)
        => requestType is
            "document.importRequested" or
            "document.externalDropRequested" or
            "document.relinkRequested" or
            "document.dragOutRequested";

    public Task DispatchAsync(RoutedWebRequest request)
    {
        string? originId = ReadString(request.Payload, "originId");
        return request.Type switch
        {
            "document.importRequested" => ImportFromPickerAsync(originId, ReadString(request.Payload, "mode") == "folder", ReadString(request.Payload, "folder") ?? ""),
            "document.externalDropRequested" => ImportExternalDropAsync(originId, ReadString(request.Payload, "folder") ?? ""),
            "document.relinkRequested" => RelinkAsync(request.Payload, originId),
            "document.dragOutRequested" => DragOutAsync(request.Payload, originId),
            _ => RejectUnknownAsync(request),
        };
    }

    private async Task ImportFromPickerAsync(string? originId, bool folder, string destinationFolder)
    {
        IWorkspaceDocumentCommands? workspace = RequireWorkspace(originId);
        if (workspace is null)
            return;
        int imported = 0;
        try
        {
            if (folder)
            {
                await foreach (WorkspaceDocumentImportResult _ in workspace.ImportFolderFromPickerAsync(_sessionToken(), destinationFolder))
                    imported++;
                if (imported > 0) PostWorkspaceChanged("import", imported, originId);
                return;
            }
            WorkspaceDocumentImportResult? result = await workspace
                .ImportFromPickerAsync(_sessionToken(), destinationFolder);
            if (result is not null)
                PostWorkspaceChanged("import", 1, originId);
        }
        catch (OperationCanceledException)
        {
        }
        catch (Exception exception)
        {
            if (imported > 0) PostWorkspaceChanged("import", imported, originId);
            if (folder)
                PostFailure($"已导入 {imported} 项。{(exception is DocumentFileOperationException known ? known.Message : "文件夹导入未完成。")}", "DOCUMENT_FOLDER_IMPORT_FAILED", originId,
                    importFolder: destinationFolder);
            else PostFailure(exception, "DOCUMENT_IMPORT_FAILED", originId, destinationFolder);
        }
    }

    private async Task ImportExternalDropAsync(string? originId, string destinationFolder)
    {
        IReadOnlyList<string> paths = _nativePaths();
        if (paths.Count == 0)
        {
            PostFailure(
                "拖入请求没有携带有效的原生文件对象。",
                "DOCUMENT_DROP_OBJECTS_MISSING", originId, importFolder: destinationFolder);
            return;
        }
        IWorkspaceDocumentCommands? workspace = RequireWorkspace(originId);
        if (workspace is null)
            return;

        int imported = 0;
        try
        {
            foreach (string path in paths.Take(MaxExternalDropFiles))
            {
                await workspace.ImportFromHostPathAsync(path, _sessionToken(), destinationFolder);
                imported++;
            }
            if (imported > 0)
                PostWorkspaceChanged("import", imported, originId);
        }
        catch (OperationCanceledException)
        {
        }
        catch (Exception exception)
        {
            if (imported > 0)
                PostWorkspaceChanged("import", imported, originId);
            PostFailure(exception, "DOCUMENT_IMPORT_FAILED", originId, destinationFolder);
        }
    }

    private async Task RelinkAsync(JsonElement payload, string? originId)
    {
        IWorkspaceDocumentCommands? workspace = RequireWorkspace(originId);
        if (workspace is null)
            return;
        string? handle = ReadString(payload, "handle");
        if (string.IsNullOrWhiteSpace(handle))
        {
            PostFailure("缺少文档授权。", "BAD_PAYLOAD", originId);
            return;
        }
        try
        {
            WorkspaceDocumentRelinkResult? result = await workspace
                .RelinkFromPickerAsync(handle, _sessionToken());
            if (result is not null)
                PostWorkspaceChanged("relink", 1, originId);
        }
        catch (OperationCanceledException)
        {
        }
        catch (Exception exception)
        {
            PostFailure(exception, "DOCUMENT_RELINK_FAILED", originId);
        }
    }

    private async Task DragOutAsync(JsonElement payload, string? originId)
    {
        IWorkspaceDocumentCommands? workspace = RequireWorkspace(originId);
        if (workspace is null)
            return;
        string? handle = ReadString(payload, "handle");
        if (string.IsNullOrWhiteSpace(handle))
        {
            PostFailure("缺少文档授权。", "BAD_PAYLOAD", originId);
            return;
        }
        CancellationToken cancellationToken = default;
        try
        {
            cancellationToken = _sessionToken();
            // OLE's nested message loop must start after WebMessageReceived returns.
            await _dispatch(() =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (!ReferenceEquals(workspace, _workspace()))
                    throw new DocumentFileOperationException(
                        "工作区会话已切换，请刷新后重试。", "DOCUMENT_SESSION_STALE");
                _dragOut(workspace.ResolveDragOutPath(handle));
            }, cancellationToken);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
        }
        catch (Exception exception)
        {
            PostFailure(exception, "DOCUMENT_DRAG_OUT_FAILED", originId);
        }
    }

    private IWorkspaceDocumentCommands? RequireWorkspace(string? originId)
    {
        IWorkspaceDocumentCommands? workspace = _workspace();
        if (workspace is null)
        {
            PostFailure(
                "文档工作区尚未连接。",
                "DOCUMENT_WORKSPACE_UNAVAILABLE", originId);
        }
        return workspace;
    }

    private void PostWorkspaceChanged(string reason, int affectedCount, string? originId)
        => _reply.PostNotification(
            "document.workspaceChanged",
            new DocumentWorkspaceChangedPayload(reason, affectedCount, originId));

    private void PostFailure(Exception exception, string fallbackCode, string? originId, string? importFolder = null)
    {
        string message = exception switch
        {
            DocumentFileOperationException value => value.Message,
            DocumentCapabilityException value => value.Message,
            _ => "文件操作未完成，请重试。",
        };
        string code = exception switch
        {
            DocumentFileOperationException value => value.Code,
            DocumentCapabilityException value => value.Code,
            _ => fallbackCode,
        };
        PostFailure(message, code, originId, retryImport: fallbackCode == "DOCUMENT_IMPORT_FAILED", importFolder: importFolder);
    }

    private void PostFailure(string message, string code, string? originId, bool retryImport = false, string? importFolder = null)
        => _reply.PostNotification(
            "document.operationFailed",
            new DocumentOperationFailedPayload(message, code, originId, retryImport, importFolder));

    private Task RejectUnknownAsync(RoutedWebRequest request)
    {
        _reply.PostOperationFailed(
            request.RequestId,
            "文档请求类型无效。",
            "UNKNOWN_TYPE");
        return Task.CompletedTask;
    }

    private static string? ReadString(JsonElement value, string name)
        => value.ValueKind == JsonValueKind.Object
            && value.TryGetProperty(name, out JsonElement item)
            && item.ValueKind == JsonValueKind.String
                ? item.GetString()
                : null;
}
