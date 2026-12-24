using System.Diagnostics;
using System.IO;
using System.Text.Json;
using VibeTable.PreviewHost;
using VibeTable.Infrastructure.Backend;

namespace VibeTable.Desktop.Services;

internal enum PaneOpenResult { Unavailable, Shown, Dismissed }

internal delegate Task<bool> RunPaneProcess(ProcessStartInfo start, CancellationToken token,
    Func<TextReader, TextWriter, Task<bool>> connect);

/// <summary>One pane per workspace. Only the native shell supplies the parent HWND.</summary>
internal sealed class DocumentPreviewPane(Func<nint> parent, ShellPreviewHandlerResolver? resolver = null,
    RunPaneProcess? runProcess = null) : IDisposable
{
    private readonly object _gate = new();
    private sealed class Session(Guid id) : IDisposable
    {
        public Guid Id { get; } = id;
        public CancellationTokenSource Lifetime { get; } = new();
        public bool Dismissed { get; set; }
        public void Dispose() => Lifetime.Dispose();
    }

    private Session? _current;
    private bool _disposed;

    public void Close(Guid? id = null)
    {
        lock (_gate)
        {
            if (id != null && id != _current?.Id) return;
            // Closing a presentation is distinct from revoking a workspace epoch.
            CancelCurrent(dismissed: id.HasValue);
        }
    }

    private void CancelCurrent(bool dismissed)
    {
        if (_current is not { } session) return;
        session.Dismissed = dismissed;
        session.Lifetime.Cancel();
        _current = null;
    }

    public void Dispose()
    {
        lock (_gate)
        {
            _disposed = true;
            Close();
        }
    }

    public Task<PaneOpenResult> OpenAsync(Guid id, string path, PaneBounds bounds,
        Action authorizeDisplay, Action unexpectedExit)
    {
        Session session;
        lock (_gate)
        {
            if (_disposed) return Task.FromResult(PaneOpenResult.Unavailable);
            CancelCurrent(dismissed: true);
            _current = session = new Session(id);
        }
        var ready = new TaskCompletionSource<PaneOpenResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        _ = Task.Run(() => RunAsync(path, bounds, session, ready, authorizeDisplay, unexpectedExit));
        return ready.Task;
    }

    private async Task RunAsync(string path, PaneBounds bounds, Session session,
        TaskCompletionSource<PaneOpenResult> ready, Action authorizeDisplay, Action unexpectedExit)
    {
        var lifetime = session.Lifetime;
        try
        {
            var token = lifetime.Token;
            token.ThrowIfCancellationRequested();
            Guid? handler = (resolver ?? new ShellPreviewHandlerResolver()).Resolve(path);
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
            async Task<bool> ConnectAsync(TextReader output, TextWriter input)
            {
                // The same deadline covers preparation and native display.
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
                timeout.CancelAfter(TimeSpan.FromSeconds(8));
                if (await output.ReadLineAsync().WaitAsync(timeout.Token).ConfigureAwait(false) != "prepared")
                    return false;
                lock (_gate)
                {
                    timeout.Token.ThrowIfCancellationRequested();
                    try { authorizeDisplay(); }
                    catch (Exception error)
                    {
                        // Preserve the original denial (in particular, resolving an expired
                        // handle removes it, so a second lookup would lose the reason).
                        ready.TrySetException(error);
                        return false;
                    }
                    input.WriteLine("show");
                    input.Flush();
                }
                if (await output.ReadLineAsync().WaitAsync(timeout.Token).ConfigureAwait(false) != "ready")
                    return false;
                lock (_gate)
                {
                    timeout.Token.ThrowIfCancellationRequested();
                    ready.TrySetResult(PaneOpenResult.Shown);
                }
                return true;
            }
            if (await (runProcess ?? RunProcessAsync)(start, token, ConnectAsync).ConfigureAwait(false)
                && !token.IsCancellationRequested) unexpectedExit();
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
                if (ReferenceEquals(_current, session)) _current = null;
                session.Dispose();
                ready.TrySetResult(session.Dismissed ? PaneOpenResult.Dismissed : PaneOpenResult.Unavailable);
            }
        }
    }

    private static async Task<bool> RunProcessAsync(ProcessStartInfo start, CancellationToken token,
        Func<TextReader, TextWriter, Task<bool>> connect)
    {
        using var job = JobObject.Create();
        using var process = Process.Start(start) ?? throw new IOException("Preview process unavailable.");
        try
        {
            // Keep a hung shell handler tied to the desktop even before its pipe reader starts.
            job.AssignProcess(process.SafeHandle.DangerousGetHandle());
            if (!await connect(process.StandardOutput, process.StandardInput).ConfigureAwait(false)) return false;
            await process.WaitForExitAsync(token).ConfigureAwait(false);
            return true;
        }
        finally
        {
            process.StandardInput.Close();
            if (!process.HasExited && !process.WaitForExit(500)) process.Kill(entireProcessTree: true);
        }
    }
}
