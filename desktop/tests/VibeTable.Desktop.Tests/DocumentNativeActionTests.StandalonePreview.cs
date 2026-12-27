using VibeTable.Contracts;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

public sealed partial class DocumentNativeActionTests
{
    [TestMethod]
    [DataRow("queued")]
    [DataRow("launching")]
    [DataRow("ordered")]
    public async Task StandalonePreviewKeepsTheLastRequestedWindow(string order)
    {
        var paused = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        int queued = 0;
        async Task Schedule(Func<Task> action)
        {
            if (order == "queued" && Interlocked.Increment(ref queued) == 1)
            {
                paused.TrySetResult();
                await resume.Task;
            }
            await Task.Run(action);
        }

        var windows = new PreviewWindows(text =>
        {
            if (text != "equipment" || order != "launching") return;
            paused.TrySetResult();
            resume.Task.WaitAsync(TimeSpan.FromSeconds(15)).GetAwaiter().GetResult();
        });
        using var preview = windows.Service();
        using var fixture = new ActionFixture(preview: preview, queue: Schedule);
        string a = fixture.AddPreview("station/notes.html", "equipment");
        string b = fixture.AddPreview("home/notes.html", "warranty");

        var first = fixture.DispatchAsync("preview", a);
        try
        {
            if (order == "ordered")
                Assert.AreEqual("document.actionCompleted", (await first).Type);
            else
                await paused.Task.WaitAsync(TimeSpan.FromSeconds(5));
            var latest = await fixture.DispatchAsync("preview", b).WaitAsync(TimeSpan.FromSeconds(5));
            Assert.AreEqual("document.actionCompleted", latest.Type);
        }
        finally
        {
            resume.TrySetResult();
        }
        var earlier = await first.WaitAsync(TimeSpan.FromSeconds(5));
        CollectionAssert.AreEqual(order == "queued" ? new[] { "warranty" } : new[] { "equipment", "warranty" },
            windows.Started);
        CollectionAssert.AreEqual(order == "queued" ? Array.Empty<string>() : new[] { "equipment" }, windows.Closed);
        if (order != "ordered") Assert.AreEqual("DOCUMENT_SESSION_STALE", ErrorCode(earlier));
        preview.Dispose();
        CollectionAssert.AreEqual(windows.Started, windows.Closed);
    }

    [TestMethod]
    [DataRow("workspace", "DOCUMENT_SESSION_STALE")]
    [DataRow("protecting", "DOCUMENT_SESSION_STALE")]
    [DataRow("revoked", "DOCUMENT_HANDLE_INVALID")]
    [DataRow("expired", "DOCUMENT_HANDLE_EXPIRED")]
    [DataRow("disposed", "PREVIEW_HOST_CREATE_FAILED")]
    public async Task StandalonePreviewRechecksTheOwnerAfterStartup(string change, string expected)
    {
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var release = new ManualResetEventSlim();
        var windows = new PreviewWindows(_ =>
        {
            started.TrySetResult();
            if (!release.Wait(TimeSpan.FromSeconds(15))) throw new TimeoutException();
        });
        using var preview = windows.Service();
        var now = DateTimeOffset.UtcNow;
        using var fixture = new ActionFixture(preview: preview, clock: () => now);
        using var other = new ActionFixture();
        var request = fixture.DispatchAsync("preview", fixture.AddPreview("station/notes.html", "contract"));
        try
        {
            await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
            switch (change)
            {
                case "workspace": fixture.SwitchTo(other); break;
                case "protecting":
                    fixture.Writable = false;
                    fixture.Phase = WorkspaceSessionPhase.Protecting;
                    break;
                case "revoked": fixture.RevokePage(); break;
                case "expired": now += DocumentCapabilityStore.DefaultTtl; break;
                case "disposed": preview.Dispose(); break;
            }
        }
        finally
        {
            release.Set();
        }
        var reply = await request.WaitAsync(TimeSpan.FromSeconds(5));
        CollectionAssert.AreEqual(new[] { "contract" }, windows.Started);
        CollectionAssert.AreEqual(windows.Started, windows.Closed);
        Assert.AreEqual(expected, ErrorCode(reply));
    }

    [TestMethod]
    public async Task DisposedStandalonePreviewDoesNotStartAHelper()
    {
        var windows = new PreviewWindows();
        using var preview = windows.Service();
        using var fixture = new ActionFixture(preview: preview);
        preview.Dispose();
        var result = await fixture.DispatchAsync("preview", fixture.Grant("preview"));
        Assert.AreEqual("PREVIEW_HOST_CREATE_FAILED", ErrorCode(result));
        Assert.IsEmpty(windows.Started);
    }

    [TestMethod]
    [DataRow("workspace")]
    [DataRow("draining")]
    [DataRow("inline")]
    public async Task QueuedStandalonePreviewUsesItsOriginalWorkspace(string change)
    {
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        int queued = 0;
        async Task Schedule(Func<Task> action)
        {
            if (Interlocked.Increment(ref queued) == 1) await release.Task;
            await Task.Run(action);
        }
        var windows = new PreviewWindows();
        using var preview = windows.Service();
        using var current = new ActionFixture(preview: preview, queue: Schedule);
        using var other = new ActionFixture();
        var request = current.DispatchAsync("preview", current.AddPreview("archive/notes.html", "archive"));
        try
        {
            if (change == "workspace") current.SwitchTo(other);
            else if (change == "draining")
            {
                current.Writable = false;
                current.Phase = WorkspaceSessionPhase.Draining;
            }
            else
            {
                var inline = await current.DispatchAsync("preview", current.Grant("inlinePreview"), "text")
                    .WaitAsync(TimeSpan.FromSeconds(5));
                Assert.AreEqual("document.actionCompleted", inline.Type);
            }
        }
        finally
        {
            release.TrySetResult();
        }
        var reply = await request.WaitAsync(TimeSpan.FromSeconds(5));
        if (change is "workspace" or "draining")
        {
            Assert.AreEqual("DOCUMENT_SESSION_STALE", ErrorCode(reply));
            Assert.IsEmpty(windows.Started);
            Assert.IsEmpty(other.Calls);
            if (change == "draining")
            {
                // A cancelled close resumes the same session, including read-only.
                current.Phase = WorkspaceSessionPhase.Idle;
                var retry = await current.DispatchAsync("preview", current.Grant("preview"));
                Assert.AreEqual("document.actionCompleted", retry.Type);
                CollectionAssert.AreEqual(new[] { "test file" }, windows.Started);
            }
        }
        else
        {
            Assert.AreEqual("document.actionCompleted", reply.Type);
            CollectionAssert.AreEqual(new[] { "archive" }, windows.Started);
        }
    }

    [TestMethod]
    public async Task FailedStandaloneLaunchPreservesTheCurrentWindowAndTheError()
    {
        var windows = new PreviewWindows(text =>
        {
            if (text == "broken") throw new DocumentPreviewException("启动失败。", "PREVIEW_HOST_CREATE_FAILED");
        });
        using var preview = windows.Service();
        using var fixture = new ActionFixture(preview: preview);
        string first = fixture.AddPreview("home/notes.html", "warranty");
        string second = fixture.AddPreview("archive/notes.html", "broken");
        Assert.AreEqual("document.actionCompleted", (await fixture.DispatchAsync("preview", first)).Type);
        Assert.AreEqual("PREVIEW_HOST_CREATE_FAILED", ErrorCode(await fixture.DispatchAsync("preview", second)));
        CollectionAssert.AreEqual(new[] { "warranty", "broken" }, windows.Started);
        Assert.IsEmpty(windows.Closed);
        preview.Dispose();
        CollectionAssert.AreEqual(new[] { "warranty" }, windows.Closed);
    }

    // Only process creation is controlled. The real controller, handle store,
    // path resolution, launch specification, and window replacement are used.
    private sealed class PreviewWindows(Action<string>? starting = null)
    {
        public List<string> Started { get; } = [];
        public List<string> Closed { get; } = [];

        public ShellDocumentPreview Service() => new(
            new ShellPreviewHandlerResolver(_ => "{228B0866-D0C2-40D3-B8D7-D8457F4DDA44}"),
            AppContext.BaseDirectory)
        {
            StartWindow = launch =>
            {
                string text = File.ReadAllText(launch.FullPath);
                Started.Add(text);
                starting?.Invoke(text);
                return new Window(() => Closed.Add(text));
            },
        };

        private sealed class Window(Action close) : IDisposable
        {
            public void Dispose() => close();
        }
    }
}
