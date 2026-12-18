using System.Diagnostics;
using System.IO;
using System.Text.Json;
using VibeTable.PreviewHost;
using VibeTable.Infrastructure.Backend;

namespace VibeTable.Desktop.Services;

/// <summary>One pane per workspace. Only the native shell supplies the parent HWND.</summary>
internal sealed class DocumentPreviewPane(Func<nint> parent) : IDisposable
{
    private readonly object _gate = new();
    private CancellationTokenSource? _current;
    private Guid _id;
    private bool _disposed;

    public void Close(Guid? id = null)
    {
        lock (_gate)
        {
            if (id != null && id != _id) return;
            _current?.Cancel();
            _current = null;
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            _disposed = true;
            Close();
        }
    }

    public Task<bool> OpenAsync(Guid id, string path, PaneBounds bounds, Action unexpectedExit)
    {
        var lifetime = new CancellationTokenSource();
        lock (_gate)
        {
            if (_disposed) { lifetime.Dispose(); return Task.FromResult(false); }
            _current?.Cancel();
            _current = lifetime;
            _id = id;
        }
        var ready = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        _ = Task.Run(() => RunAsync(path, bounds, lifetime, ready, unexpectedExit));
        return ready.Task;
    }

    private async Task RunAsync(string path, PaneBounds bounds, CancellationTokenSource lifetime,
        TaskCompletionSource<bool> ready, Action unexpectedExit)
    {
        try
        {
            var token = lifetime.Token;
            token.ThrowIfCancellationRequested();
            Guid? handler = new ShellPreviewHandlerResolver().Resolve(path);
            if (handler is null) return;
            nint hwnd = parent();
            if (hwnd == 0) return;
            var spec = PreviewHostLaunchSpec.Create(AppContext.BaseDirectory, path, handler.Value);
            var start = spec.CreateStartInfo();
            // Source builds use the desktop apphost directly, packaged builds use VibeTable.Next.
            if (Environment.ProcessPath is { } app && Path.GetFileName(app) == "VibeTable.Desktop.exe")
                start.FileName = app;
            start.RedirectStandardInput = true;
            start.RedirectStandardOutput = true;
            start.Environment[EmbeddedPreview.EnvironmentKey] = JsonSerializer.Serialize(
                new EmbeddedPreview(Environment.ProcessId, hwnd.ToInt64(), bounds));
            token.ThrowIfCancellationRequested();
            using var job = JobObject.Create();
            using var process = Process.Start(start) ?? throw new IOException("Preview process unavailable.");
            try
            {
                // Keep a hung shell handler tied to the desktop even before its pipe reader starts.
                job.AssignProcess(process.SafeHandle.DangerousGetHandle());
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
                timeout.CancelAfter(TimeSpan.FromSeconds(8));
                if (await process.StandardOutput.ReadLineAsync().WaitAsync(timeout.Token).ConfigureAwait(false) != "ready")
                    return;
                token.ThrowIfCancellationRequested();
                ready.TrySetResult(true);
                await process.WaitForExitAsync(token).ConfigureAwait(false);
                if (!token.IsCancellationRequested) unexpectedExit();
            }
            finally
            {
                process.StandardInput.Close();
                if (!process.HasExited && !process.WaitForExit(500)) process.Kill(entireProcessTree: true);
            }
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception exception)
        {
            Trace.TraceWarning("Embedded preview unavailable: {0}", exception.GetType().Name);
        }
        finally
        {
            lock (_gate)
            {
                if (ReferenceEquals(_current, lifetime)) _current = null;
                lifetime.Dispose();
            }
            ready.TrySetResult(false);
        }
    }
}
