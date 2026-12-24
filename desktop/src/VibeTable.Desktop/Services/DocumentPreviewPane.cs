using System.Diagnostics;
using System.IO;
using System.Text.Json;
using System.Windows.Threading;
using VibeTable.PreviewHost;
using VibeTable.Infrastructure.Backend;

namespace VibeTable.Desktop.Services;

internal enum PaneOpenResult { Unavailable, Shown, Dismissed }

internal delegate Task<bool> RunPaneProcess(ProcessStartInfo start, CancellationToken token,
    Func<TextReader, TextWriter, Task<bool>> connect);

/// <summary>One pane per workspace. Only the native shell supplies the parent HWND.</summary>
internal sealed class DocumentPreviewPane(Func<PaneBounds, DocumentPreviewFrame?> createFrame,
    ShellPreviewHandlerResolver? resolver = null, RunPaneProcess? runProcess = null, Dispatcher? owner = null) : IDisposable
{
    private readonly object _gate = new();
    private sealed class Session(Guid id) : IDisposable
    {
        public Guid Id { get; } = id;
        public CancellationTokenSource Lifetime { get; } = new();
        public DocumentPreviewFrame? Frame { get; set; }
        public bool Dismissed { get; set; }
        public void Dispose() => Lifetime.Dispose();
    }

    private Session? _current;
    private bool _disposed;

    // Create, reveal, retire and destroy the frame on its owning thread.
    // Never wait for the dispatcher while holding the session gate.
    private void OnOwner(Action action)
    {
        void Apply() { lock (_gate) action(); }
        if (owner is null || owner.CheckAccess()) Apply();
        else owner.Invoke(Apply);
    }

    public void Close(Guid? id = null) => OnOwner(() =>
    {
        if (id != null && id != _current?.Id) return;
        CancelCurrent(dismissed: id.HasValue);
    });

    private void CancelCurrent(bool dismissed)
    {
        if (_current is not { } session) return;
        _current = null;
        session.Dismissed = dismissed;
        session.Frame?.Hide();
        session.Lifetime.Cancel();
    }

    public void Dispose() => OnOwner(() =>
    {
        _disposed = true;
        CancelCurrent(dismissed: false);
    });

    public Task<PaneOpenResult> OpenAsync(Guid id, string path, PaneBounds bounds,
        Action authorizeDisplay, Action unexpectedExit)
    {
        var ready = new TaskCompletionSource<PaneOpenResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        OnOwner(() =>
        {
            if (_disposed)
            {
                ready.TrySetResult(PaneOpenResult.Unavailable);
                return;
            }
            CancelCurrent(dismissed: true);
            var session = _current = new Session(id);
            _ = Task.Run(() => RunAsync(path, bounds, session, ready, authorizeDisplay, unexpectedExit));
        });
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
            OnOwner(() =>
            {
                if (_current == session) session.Frame = createFrame(bounds);
            });
            if (session.Frame is not { } frame) return;
            var spec = PreviewHostLaunchSpec.Create(AppContext.BaseDirectory, path, handler.Value);
            var start = spec.CreateStartInfo();
            // Source builds use the desktop apphost directly, packaged builds use VibeTable.Next.
            if (Environment.ProcessPath is { } app && Path.GetFileName(app) == "VibeTable.Desktop.exe")
                start.FileName = app;
            start.RedirectStandardInput = true;
            start.RedirectStandardOutput = true;
            start.Environment[EmbeddedPreview.EnvironmentKey] = JsonSerializer.Serialize(
                new EmbeddedPreview(Environment.ProcessId, frame.Handle.ToInt64()));
            token.ThrowIfCancellationRequested();
            bool Authorized(CancellationToken deadline)
            {
                deadline.ThrowIfCancellationRequested();
                if (_current != session) return false;
                try { authorizeDisplay(); }
                catch (Exception error)
                {
                    // Resolving an expired handle removes it. Preserve the original denial.
                    ready.TrySetException(error);
                    return false;
                }
                return true;
            }

            async Task<bool> ConnectAsync(TextReader output, TextWriter input)
            {
                // The same deadline covers preparation and native display.
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
                timeout.CancelAfter(TimeSpan.FromSeconds(8));
                if (await output.ReadLineAsync().WaitAsync(timeout.Token).ConfigureAwait(false) != "prepared")
                    return false;
                lock (_gate)
                {
                    if (!Authorized(timeout.Token)) return false;
                    input.WriteLine("show");
                    input.Flush();
                }
                if (await output.ReadLineAsync().WaitAsync(timeout.Token).ConfigureAwait(false) != "ready")
                    return false;
                // A buffered "show" may reach an old child after Close. It can
                // only draw inside its own hidden frame, never the replacement.
                bool shown = false;
                OnOwner(() =>
                {
                    if (!Authorized(timeout.Token) || !frame.Show()) return;
                    shown = ready.TrySetResult(PaneOpenResult.Shown);
                });
                return shown;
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
            try
            {
                OnOwner(() =>
                {
                    if (_current == session) _current = null;
                    session.Frame?.Dispose();
                });
            }
            catch (OperationCanceledException) when (owner?.HasShutdownStarted == true)
            {
                // The owning thread is shutting down with its entire window tree.
            }
            finally
            {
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
