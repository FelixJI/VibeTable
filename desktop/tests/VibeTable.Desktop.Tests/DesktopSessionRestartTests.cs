using System.Diagnostics;
using System.IO;
using System.Text.Json;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class DesktopSessionRestartTests
{
    [TestMethod]
    public async Task RestartCanReacquireTheDataRootOnlyAfterThePreviousHostExits()
    {
        string root = Directory.CreateTempSubdirectory("vibetable-session-restart-").FullName;
        string data = Path.Combine(root, "local-data");
        string controls = Directory.CreateDirectory(Path.Combine(root, "controls")).FullName;
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(45));
        using var owner = Start(root, controls);
        try
        {
            string statePath = Path.Combine(controls, "host-lifecycle-state.json");
            while (!File.Exists(statePath))
            {
                Assert.IsFalse(owner.HasExited, "The host exited before publishing startup state.");
                await Task.Delay(100, deadline.Token);
            }
            using var state = JsonDocument.Parse(await File.ReadAllTextAsync(statePath, deadline.Token));
            Assert.AreEqual(owner.Id, state.RootElement.GetProperty("hostProcessId").GetInt32());
            Assert.IsFalse(state.RootElement.GetProperty("windowVisible").GetBoolean());
            Assert.IsTrue(DataRootSessionLock.IsHeldByAnotherProcess(data));

            using var contender = Start(root, controls);
            try
            {
                await contender.WaitForExitAsync(deadline.Token);
                Assert.AreEqual(6, contender.ExitCode);
            }
            finally
            {
                StopIfRunning(contender);
            }
            await File.WriteAllTextAsync(Path.Combine(controls, "host-normal-close.request"), "", deadline.Token);
            await owner.WaitForExitAsync(deadline.Token);
            Assert.AreEqual(0, owner.ExitCode);
            using var nextSession = DataRootSessionLock.Acquire(data);
            Assert.IsNotNull(nextSession);
        }
        finally
        {
            StopIfRunning(owner);
            // WebView2's browser process can release its profile after the WPF
            // process exits. Keep the session-lock assertion independent of it.
            var cleanup = Stopwatch.StartNew();
            while (true)
            {
                try
                {
                    Directory.Delete(root, recursive: true);
                    break;
                }
                catch (IOException) when (cleanup.Elapsed < TimeSpan.FromSeconds(10))
                {
                    await Task.Delay(100);
                }
            }
        }
    }

    private static Process Start(string root, string controls)
    {
        var info = new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, "VibeTable.Desktop.exe"))
        {
            UseShellExecute = false,
            WindowStyle = ProcessWindowStyle.Hidden,
            ArgumentList = { "--test-mode", "--autostart", "--test-mode-tray-lifecycle",
                "--readiness-dir", root, "--e2e-controls-dir", controls },
        };
        return Process.Start(info) ?? throw new InvalidOperationException("Desktop host did not start.");
    }

    private static void StopIfRunning(Process process)
    {
        if (process.HasExited) return;
        process.Kill(entireProcessTree: true);
        Assert.IsTrue(process.WaitForExit(10_000));
    }
}
