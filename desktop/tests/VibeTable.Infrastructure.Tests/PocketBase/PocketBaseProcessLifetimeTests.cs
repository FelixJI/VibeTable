using System.ComponentModel;
using System.Diagnostics;
using VibeTable.Infrastructure.PocketBase;

namespace VibeTable.Infrastructure.Tests.PocketBase;

[TestClass]
public sealed class PocketBaseProcessLifetimeTests
{
    [TestMethod]
    public async Task SidecarProcessPreservesUtf8ArgumentsAndTerminatesOnOwnerDisposal()
    {
        DirectoryInfo? root = new(AppContext.BaseDirectory);
        while (root is not null && !File.Exists(Path.Combine(root.FullName, ".node-version")))
            root = root.Parent;
        Assert.IsNotNull(root);
        string version = File.ReadAllText(Path.Combine(root.FullName, ".node-version")).Trim();
        string node = Path.Combine(root.FullName, ".tools", "node", $"node-v{version}-win-x64", "node.exe");
        const string script = """
            console.log(process.argv[1]);
            console.error(process.env.VIBETABLE_PROCESS_TEST);
            setTimeout(() => {}, 60000);
            """;
        var request = new PocketBaseProcessStartRequest(node, root.FullName,
            ["-e", script, "工作区 A"], new Dictionary<string, string> { ["VIBETABLE_PROCESS_TEST"] = "诊断" });
        await using var sidecar = new SystemPocketBaseProcessFactory().Start(request);
        using var process = Process.GetProcessById(sidecar.Id);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));

        try
        {
            Assert.AreEqual("工作区 A", await sidecar.StandardOutput.ReadLineAsync(timeout.Token));
            Assert.AreEqual("诊断", await sidecar.StandardError.ReadLineAsync(timeout.Token));
            Assert.IsFalse(sidecar.HasExited);
            Assert.IsNull(sidecar.ExitCode);

            await sidecar.DisposeAsync();
            await process.WaitForExitAsync(timeout.Token);
            Assert.IsTrue(process.HasExited);
        }
        finally
        {
            if (!process.HasExited)
            {
                process.Kill();
                await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
            }
        }
    }

    [TestMethod]
    public void MissingSidecarIsReportedAtTheProcessBoundary()
    {
        var missing = new PocketBaseProcessStartRequest(
            Path.Combine(AppContext.BaseDirectory, "missing-sidecar.exe"), null, [], new Dictionary<string, string>());
        var error = Assert.ThrowsExactly<InvalidOperationException>(() => new SystemPocketBaseProcessFactory().Start(missing));
        Assert.IsInstanceOfType<Win32Exception>(error.InnerException);
    }
}
