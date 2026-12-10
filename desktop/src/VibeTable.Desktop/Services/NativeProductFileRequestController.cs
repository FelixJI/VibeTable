using System.IO;
using System.Text.Json;
using System.Windows;
using Microsoft.Win32;
using VibeTable.Contracts;

namespace VibeTable.Desktop.Services;

public sealed record NativeAttachmentSelection(
    IReadOnlyList<string> Paths,
    bool PickerWasShown);

/// <summary>
/// Native capabilities used by product file requests. The production adapter
/// owns Windows dialogs, WebView native file objects, test-mode controls, and
/// preview dispatch; controller tests use the same closed seam in memory.
/// </summary>
public interface INativeProductFileHost
{
    string? SelectImportSource();

    string? SelectExportTarget(string format, string defaultName);

    NativeAttachmentSelection SelectAttachmentSources(bool replacement);

    string? SelectAttachmentTarget(string suggestedName);

    string CreateAttachmentPreviewPath(string suggestedName);

    Task PreviewAttachmentAsync(string fullPath);
}

/// <summary>
/// Narrow RPC port required by native product file requests. It prevents the
/// request state machine from depending on the full product-data gateway.
/// </summary>
public interface IProductFileRpcGateway
{
    IProductFileRpcGateway Capture() => this;

    bool IsAvailable { get; }

    Task<JsonElement> RegisterImportSourceAsync(
        JsonElement parameters,
        CancellationToken cancellationToken);

    Task<JsonElement> RegisterExportTargetAsync(
        JsonElement parameters,
        CancellationToken cancellationToken);

    Task<JsonElement> ApplyAttachmentChangeAsync(
        JsonElement parameters,
        CancellationToken cancellationToken);

    Task<JsonElement> SaveAttachmentAsync(
        JsonElement parameters,
        CancellationToken cancellationToken);
}

/// <summary>
/// Owns the renderer-to-native file request state machine: native selection,
/// trusted path materialization, payload validation, correlation, cancellation,
/// and stable failure mapping. The WPF composition root only routes requests.
/// </summary>
public sealed class NativeProductFileRequestController
{
    private readonly IWebReplySink _reply;
    private readonly IProductFileRpcGateway _gateway;
    private readonly INativeProductFileHost _host;
    private readonly Func<CancellationToken> _sessionToken;
    private readonly Action<string>? _trace;

    public NativeProductFileRequestController(
        IWebReplySink reply,
        IProductFileRpcGateway gateway,
        INativeProductFileHost host,
        Func<CancellationToken>? sessionToken = null,
        Action<string>? trace = null)
    {
        _reply = reply ?? throw new ArgumentNullException(nameof(reply));
        _gateway = gateway ?? throw new ArgumentNullException(nameof(gateway));
        _host = host ?? throw new ArgumentNullException(nameof(host));
        _sessionToken = sessionToken ?? (() => CancellationToken.None);
        _trace = trace;
    }

    public static bool Handles(string requestType)
        => requestType is
            "data.importSourceRequested" or
            "data.exportTargetRequested" or
            "file.uploadRequested" or
            "file.replaceRequested" or
            "file.removeRequested" or
            "file.previewRequested" or
            "file.downloadRequested";

    public Task DispatchAsync(RoutedWebRequest request)
    {
        IProductFileRpcGateway captured = _gateway.Capture();
        CancellationToken token = _sessionToken();
        // Windows dialogs pump messages. Capture before showing one, so a
        // workspace switch cannot register the result in a different binding.
        return new NativeProductFileRequestController(_reply, captured, _host, () => token, _trace)
            .DispatchCapturedAsync(request);
    }

    private Task DispatchCapturedAsync(RoutedWebRequest request)
        => request.Type switch
        {
            "data.importSourceRequested" => PickImportSourceAsync(request),
            "data.exportTargetRequested" => PickExportTargetAsync(request),
            "file.uploadRequested" => UploadAttachmentsAsync(request),
            "file.replaceRequested" => ReplaceAttachmentAsync(request),
            "file.removeRequested" => RemoveAttachmentAsync(request),
            "file.previewRequested" => PreviewAttachmentAsync(request),
            "file.downloadRequested" => DownloadAttachmentAsync(request),
            _ => RejectUnknownAsync(request),
        };

    private Task PickImportSourceAsync(RoutedWebRequest request)
    {
        if (!RequireGateway(request))
            return Task.CompletedTask;
        string? selectedPath = _host.SelectImportSource();
        if (selectedPath is null)
        {
            PostFailure(request, "Import cancelled.", "CANCELLED");
            return Task.CompletedTask;
        }
        return RegisterPickedPathAsync(
            _gateway.RegisterImportSourceAsync,
            request,
            () =>
            {
                var info = new FileInfo(selectedPath);
                return new
                {
                    path = info.FullName,
                    sizeBytes = info.Length,
                    mimeType = (string?)null,
                };
            });
    }

    private Task PickExportTargetAsync(RoutedWebRequest request)
    {
        if (!RequireGateway(request))
            return Task.CompletedTask;
        string format = ReadString(request.Payload, "format") == "xlsx" ? "xlsx" : "csv";
        string defaultName = SafeFileName(ReadString(request.Payload, "defaultName"))
            ?? $"vibetable-export.{format}";
        string? selectedPath = _host.SelectExportTarget(format, defaultName);
        if (selectedPath is null)
        {
            PostFailure(request, "Export cancelled.", "CANCELLED");
            return Task.CompletedTask;
        }
        return RegisterPickedPathAsync(
            _gateway.RegisterExportTargetAsync,
            request,
            () => new { path = selectedPath });
    }

    private Task UploadAttachmentsAsync(RoutedWebRequest request)
    {
        NativeAttachmentSelection selection = _host.SelectAttachmentSources(
            replacement: false);
        if (selection.Paths.Count == 0)
        {
            PostFailure(
                request,
                selection.PickerWasShown
                    ? "已取消选择附件。"
                    : "上传请求没有携带有效的原生文件对象。",
                selection.PickerWasShown
                    ? "CANCELLED"
                    : "ATTACHMENT_UPLOAD_OBJECTS_MISSING");
            return Task.CompletedTask;
        }
        _trace?.Invoke(
            $"Attachment upload request accepted; files={selection.Paths.Count}; " +
            $"requestIdPresent={!string.IsNullOrWhiteSpace(request.RequestId)}");
        return ApplyAttachmentChangeAsync(request, selection.Paths, []);
    }

    private Task ReplaceAttachmentAsync(RoutedWebRequest request)
    {
        NativeAttachmentSelection selection = _host.SelectAttachmentSources(
            replacement: true);
        string? storedName = ReadString(request.Payload, "storedName");
        if (selection.Paths.Count != 1 || string.IsNullOrWhiteSpace(storedName))
        {
            bool cancelled = selection.PickerWasShown && selection.Paths.Count == 0;
            PostFailure(
                request,
                cancelled
                    ? "已取消选择替换文件。"
                    : "附件替换必须携带一个原生文件和已有附件标识。",
                cancelled ? "CANCELLED" : "ATTACHMENT_REPLACE_INVALID");
            return Task.CompletedTask;
        }
        return ApplyAttachmentChangeAsync(request, selection.Paths, [storedName]);
    }

    private Task RemoveAttachmentAsync(RoutedWebRequest request)
    {
        string? storedName = ReadString(request.Payload, "storedName");
        if (string.IsNullOrWhiteSpace(storedName))
        {
            PostFailure(request, "缺少托管附件标识。", "BAD_PAYLOAD");
            return Task.CompletedTask;
        }
        return ApplyAttachmentChangeAsync(request, [], [storedName]);
    }

    private async Task ApplyAttachmentChangeAsync(
        RoutedWebRequest request,
        IReadOnlyList<string> hostPaths,
        IReadOnlyList<string> removeStoredNames)
    {
        _trace?.Invoke(
            $"Attachment change starting; type={request.Type}; " +
            $"uploads={hostPaths.Count}; removals={removeStoredNames.Count}");
        if (!_gateway.IsAvailable
            || !TryReadAttachmentContext(
                request.Payload,
                requireDigest: true,
                out Dictionary<string, object?> context))
        {
            PostFailure(
                request,
                "缺少最新附件行版本，请刷新后重试。",
                "ATTACHMENT_CONTEXT_INVALID");
            return;
        }
        string? attachmentId = ReadString(request.Payload, "attachmentId");
        if (removeStoredNames.Count > 0 && (string.IsNullOrWhiteSpace(attachmentId) || attachmentId.Length > 2048))
        {
            PostFailure(request, "附件版本标识无效，请重新列举。", "BAD_PAYLOAD");
            return;
        }
        context["removeAttachmentIds"] = removeStoredNames.Count == 0 ? Array.Empty<string>() : new[] { attachmentId };
        context["hostPaths"] = hostPaths;
        context["removeStoredNames"] = removeStoredNames;
        CancellationToken token = _sessionToken();
        try
        {
            JsonElement result = await _gateway.ApplyAttachmentChangeAsync(
                JsonSerializer.SerializeToElement(context),
                token);
            _trace?.Invoke($"Attachment change completed; type={request.Type}");
            _reply.PostResponse(request.Type, request.RequestId, result);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
        }
        catch (Exception exception)
        {
            _trace?.Invoke(
                $"Attachment change failed; type={request.Type}; " +
                $"exception={exception.GetType().Name}");
            PostFailure(
                request,
                "托管附件变更失败，请刷新记录后重试。",
                "ATTACHMENT_CHANGE_FAILED");
        }
    }

    private async Task PreviewAttachmentAsync(RoutedWebRequest request)
    {
        if (!TryPrepareAttachmentSave(
                request,
                "附件预览参数无效。",
                out Dictionary<string, object?> context,
                out string suggestedName))
        {
            return;
        }
        CancellationToken token = _sessionToken();
        try
        {
            token.ThrowIfCancellationRequested();
            string previewPath = _host.CreateAttachmentPreviewPath(suggestedName);
            token.ThrowIfCancellationRequested();
            context["outputPath"] = previewPath;
            await _gateway.SaveAttachmentAsync(
                JsonSerializer.SerializeToElement(context),
                token);
            token.ThrowIfCancellationRequested();
            await _host.PreviewAttachmentAsync(previewPath);
            token.ThrowIfCancellationRequested();
            PostAttachmentResponse(
                request,
                new { outcome = "opened", reason = (string?)null });
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            PostFailure(request, "托管附件预览已取消。", "CANCELLED");
        }
        catch (DocumentPreviewException exception)
            when (string.Equals(
                exception.Code,
                "PREVIEW_HANDLER_UNAVAILABLE",
                StringComparison.Ordinal))
        {
            if (token.IsCancellationRequested)
            {
                PostFailure(request, "托管附件预览已取消。", "CANCELLED");
            }
            else
            {
                PostAttachmentResponse(
                    request,
                    new
                    {
                        outcome = "unavailable",
                        reason = "PREVIEW_HANDLER_UNAVAILABLE",
                    });
            }
        }
        catch (DocumentPreviewException exception)
        {
            if (token.IsCancellationRequested)
                PostFailure(request, "托管附件预览已取消。", "CANCELLED");
            else
                PostFailure(request, exception.Message, exception.Code);
        }
        catch (Exception)
        {
            if (token.IsCancellationRequested)
                PostFailure(request, "托管附件预览已取消。", "CANCELLED");
            else
                PostFailure(
                    request,
                    "托管附件预览失败，请稍后重试。",
                    "ATTACHMENT_PREVIEW_FAILED");
        }
    }

    private async Task DownloadAttachmentAsync(RoutedWebRequest request)
    {
        if (!TryPrepareAttachmentSave(
                request,
                "附件下载参数无效。",
                out Dictionary<string, object?> context,
                out string suggestedName))
        {
            return;
        }
        CancellationToken token = _sessionToken();
        try
        {
            token.ThrowIfCancellationRequested();
            string? outputPath = _host.SelectAttachmentTarget(suggestedName);
            token.ThrowIfCancellationRequested();
            if (outputPath is null)
            {
                PostAttachmentResponse(request, new { outcome = "cancelled" });
                return;
            }
            context["outputPath"] = outputPath;
            await _gateway.SaveAttachmentAsync(
                JsonSerializer.SerializeToElement(context),
                token);
            token.ThrowIfCancellationRequested();
            PostAttachmentResponse(request, new { outcome = "saved" });
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            PostFailure(request, "托管附件下载已取消。", "CANCELLED");
        }
        catch (Exception)
        {
            if (token.IsCancellationRequested)
                PostFailure(request, "托管附件下载已取消。", "CANCELLED");
            else
                PostFailure(
                    request,
                    "托管附件下载失败，请重试。",
                    "ATTACHMENT_DOWNLOAD_FAILED");
        }
    }

    private bool TryPrepareAttachmentSave(
        RoutedWebRequest request,
        string invalidContextMessage,
        out Dictionary<string, object?> context,
        out string suggestedName)
    {
        suggestedName = string.Empty;
        context = [];
        if (!_gateway.IsAvailable
            || !TryReadAttachmentContext(
                request.Payload,
                requireDigest: false,
                out _))
        {
            PostFailure(request, invalidContextMessage, "ATTACHMENT_CONTEXT_INVALID");
            return false;
        }
        string? storedName = ReadString(request.Payload, "storedName");
        string? originalName = ReadString(request.Payload, "originalName");
        string? attachmentId = ReadString(request.Payload, "attachmentId");
        if (string.IsNullOrWhiteSpace(storedName) || string.IsNullOrWhiteSpace(attachmentId) || attachmentId.Length > 2048)
        {
            PostFailure(request, "缺少托管附件标识。", "BAD_PAYLOAD");
            return false;
        }
        context["attachmentId"] = attachmentId;
        suggestedName = SafeFileName(originalName)
            ?? SafeFileName(storedName)
            ?? "attachment.bin";
        return true;
    }

    private async Task RegisterPickedPathAsync(
        Func<JsonElement, CancellationToken, Task<JsonElement>> register,
        RoutedWebRequest request,
        Func<object> materializeParameters)
    {
        CancellationToken token = _sessionToken();
        try
        {
            JsonElement grant = await register(
                JsonSerializer.SerializeToElement(materializeParameters()),
                token);
            token.ThrowIfCancellationRequested();
            _reply.PostResponse(request.Type, request.RequestId, grant);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
        }
        catch (Exception exception)
        {
            _trace?.Invoke(
                $"Path grant failed; type={request.Type}; " +
                $"exception={exception.GetType().Name}");
            PostFailure(
                request,
                "无法使用所选位置，请重新选择后重试。",
                "PATH_GRANT_FAILED");
        }
    }

    private bool RequireGateway(RoutedWebRequest request)
    {
        if (_gateway.IsAvailable)
            return true;
        PostFailure(
            request,
            "Local data service is unavailable.",
            "BACKEND_UNAVAILABLE");
        return false;
    }

    private Task RejectUnknownAsync(RoutedWebRequest request)
    {
        PostFailure(
            request,
            "原生文件请求类型无效。",
            "UNKNOWN_TYPE");
        return Task.CompletedTask;
    }

    private void PostFailure(RoutedWebRequest request, string message, string code)
    {
        if (request.RequestId is null)
            return;
        _reply.PostOperationFailed(
            request.RequestId,
            message,
            code,
            request.Type);
    }

    private void PostAttachmentResponse(RoutedWebRequest request, object payload)
    {
        if (request.RequestId is null)
            return;
        _reply.PostResponse(request.Type, request.RequestId, payload);
    }

    private static bool TryReadAttachmentContext(
        JsonElement payload,
        bool requireDigest,
        out Dictionary<string, object?> context)
    {
        context = new Dictionary<string, object?>(StringComparer.Ordinal);
        foreach (string name in new[] { "tableId", "recordId", "fieldId" })
        {
            string? value = ReadString(payload, name);
            if (string.IsNullOrWhiteSpace(value))
            {
                context.Clear();
                return false;
            }
            context[name] = value;
        }
        if (!requireDigest)
            return true;
        string? schemaRevision = ReadString(payload, "schemaRevision");
        string? expectedDigest = ReadString(payload, "expectedDigest");
        if (string.IsNullOrWhiteSpace(schemaRevision) || !IsRowDigest(expectedDigest))
        {
            context.Clear();
            return false;
        }
        context["schemaRevision"] = schemaRevision;
        context["expectedDigest"] = expectedDigest;
        return true;
    }

    private static bool IsRowDigest(string? value)
        => value is { Length: 71 }
            && value.StartsWith("sha256:", StringComparison.Ordinal)
            && value.AsSpan(7).IndexOfAnyExcept("0123456789abcdef".AsSpan()) < 0;

    private static string? SafeFileName(string? value)
    {
        if (string.IsNullOrWhiteSpace(value))
            return null;
        string name = Path.GetFileName(value);
        return name.Length is > 0 and <= 255
            && name.IndexOfAny(Path.GetInvalidFileNameChars()) < 0
                ? name
                : null;
    }

    private static string? ReadString(JsonElement value, string name)
        => value.ValueKind == JsonValueKind.Object
            && value.TryGetProperty(name, out JsonElement item)
            && item.ValueKind == JsonValueKind.String
                ? item.GetString()
                : null;
}

internal sealed class ProductFileRpcGatewayAdapter(
    Func<JsonRpcProductDataGateway?> gateway) : IProductFileRpcGateway
{
    public bool IsAvailable => gateway() is not null;
    public IProductFileRpcGateway Capture()
    {
        JsonRpcProductDataGateway? captured = gateway();
        return new ProductFileRpcGatewayAdapter(() => captured);
    }

    public Task<JsonElement> RegisterImportSourceAsync(
        JsonElement parameters,
        CancellationToken cancellationToken)
        => RequireGateway().RegisterImportSourceAsync(parameters, cancellationToken);

    public Task<JsonElement> RegisterExportTargetAsync(
        JsonElement parameters,
        CancellationToken cancellationToken)
        => RequireGateway().RegisterExportTargetAsync(parameters, cancellationToken);

    public Task<JsonElement> ApplyAttachmentChangeAsync(
        JsonElement parameters,
        CancellationToken cancellationToken)
        => RequireGateway().ApplyHostAttachmentChangeAsync(parameters, cancellationToken);

    public Task<JsonElement> SaveAttachmentAsync(
        JsonElement parameters,
        CancellationToken cancellationToken)
        => RequireGateway().SaveAttachmentToHostAsync(parameters, cancellationToken);

    private JsonRpcProductDataGateway RequireGateway()
        => gateway() ?? throw new InvalidOperationException(
            "The product file RPC gateway is unavailable.");
}

internal sealed class WindowsNativeProductFileHost : INativeProductFileHost
{
    private readonly Window _owner;
    private readonly Func<IReadOnlyList<string>> _nativePaths;
    private readonly string? _e2eControlsDir;
    private readonly string _attachmentPreviewRoot;
    private readonly ILocalDocumentPreview _attachmentPreview;

    public WindowsNativeProductFileHost(
        Window owner,
        Func<IReadOnlyList<string>> nativePaths,
        string? e2eControlsDir,
        string attachmentPreviewRoot,
        ILocalDocumentPreview attachmentPreview)
    {
        _owner = owner ?? throw new ArgumentNullException(nameof(owner));
        _nativePaths = nativePaths ?? throw new ArgumentNullException(nameof(nativePaths));
        _e2eControlsDir = e2eControlsDir;
        _attachmentPreviewRoot = Path.GetFullPath(attachmentPreviewRoot);
        _attachmentPreview = attachmentPreview
            ?? throw new ArgumentNullException(nameof(attachmentPreview));
    }

    public string? SelectImportSource()
    {
        string? testPath = ReadE2eControlPath(
            "import-source.txt",
            requireExistingFile: true);
        if (testPath is not null)
            return testPath;
        var dialog = new OpenFileDialog
        {
            CheckFileExists = true,
            Multiselect = false,
            Title = "Import table data",
            Filter = "Supported data|*.xlsx;*.xlsm;*.csv|Excel workbook|*.xlsx;*.xlsm|CSV file|*.csv",
        };
        return dialog.ShowDialog(_owner) == true ? dialog.FileName : null;
    }

    public string? SelectExportTarget(string format, string defaultName)
    {
        string? testPath = ReadE2eControlPath(
            "export-target.txt",
            requireExistingFile: false);
        if (testPath is not null)
            return testPath;
        var dialog = new SaveFileDialog
        {
            FileName = defaultName,
            AddExtension = true,
            DefaultExt = $".{format}",
            OverwritePrompt = true,
            Title = "Export table data",
            Filter = format == "xlsx" ? "Excel workbook|*.xlsx" : "CSV file|*.csv",
        };
        return dialog.ShowDialog(_owner) == true ? dialog.FileName : null;
    }

    public NativeAttachmentSelection SelectAttachmentSources(bool replacement)
    {
        IReadOnlyList<string> paths = _nativePaths();
        if (paths.Count > 0)
            return new NativeAttachmentSelection(paths, PickerWasShown: false);
        if (_e2eControlsDir is not null)
        {
            string controlName = replacement
                ? "attachment-replacement-source.txt"
                : "attachment-source.txt";
            string? controlled = ReadE2eControlPath(controlName, requireExistingFile: true);
            if (controlled is not null)
                return new NativeAttachmentSelection([controlled], PickerWasShown: false);
        }
        var dialog = new OpenFileDialog
        {
            CheckFileExists = true,
            Multiselect = !replacement,
            Title = replacement ? "Replace attachment" : "Add attachments",
            Filter = "All files|*.*",
        };
        IReadOnlyList<string> selected = dialog.ShowDialog(_owner) == true
            ? dialog.FileNames
            : [];
        return new NativeAttachmentSelection(selected, PickerWasShown: true);
    }

    public string? SelectAttachmentTarget(string suggestedName)
    {
        string? testPath = ReadE2eControlPath(
            "attachment-target.txt",
            requireExistingFile: false);
        if (testPath is not null)
            return testPath;
        var dialog = new SaveFileDialog
        {
            FileName = suggestedName,
            AddExtension = false,
            CheckPathExists = true,
            OverwritePrompt = true,
            Title = "保存托管附件",
            Filter = "所有文件|*.*",
        };
        return dialog.ShowDialog(_owner) == true ? dialog.FileName : null;
    }

    public string CreateAttachmentPreviewPath(string suggestedName)
        => Path.Combine(
            _attachmentPreviewRoot,
            $"{Guid.NewGuid():N}-{suggestedName}");

    public Task PreviewAttachmentAsync(string fullPath)
        => _owner.Dispatcher.InvokeAsync(() =>
        {
            if (!_attachmentPreview.CanPreview(fullPath))
            {
                throw new DocumentPreviewException(
                    "系统没有为此文件类型注册安全预览器。",
                    "PREVIEW_HANDLER_UNAVAILABLE");
            }
            _attachmentPreview.Show(fullPath);
        }).Task;

    private string? ReadE2eControlPath(
        string controlName,
        bool requireExistingFile)
    {
        if (_e2eControlsDir is null)
            return null;
        string controlPath = Path.Combine(_e2eControlsDir, controlName);
        if (!File.Exists(controlPath))
        {
            throw new InvalidOperationException(
                $"Missing test-mode control file: {controlName}");
        }
        string value = File.ReadAllText(controlPath).Trim();
        if (string.IsNullOrWhiteSpace(value))
        {
            throw new InvalidOperationException(
                $"Empty test-mode control file: {controlName}");
        }
        if (IsNativeDialogControl(value, Environment.GetEnvironmentVariable("GITHUB_ACTIONS"),
            Environment.GetEnvironmentVariable("CI"))) return null;
        string fullPath = Path.GetFullPath(value);
        if (requireExistingFile && !File.Exists(fullPath))
        {
            throw new FileNotFoundException(
                $"Test-mode selected file does not exist: {controlName}",
                fullPath);
        }
        return fullPath;
    }

    internal static bool IsNativeDialogControl(string value, string? githubActions, string? ci)
    {
        if (value != "native-dialog") return false;
        if (githubActions != "true" || ci != "true")
            throw new InvalidOperationException("Native dialog test control requires the controlled GitHub CI runner.");
        return true;
    }
}
