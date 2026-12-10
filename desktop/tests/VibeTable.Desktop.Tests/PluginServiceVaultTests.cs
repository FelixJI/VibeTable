using System.Security.Cryptography;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class PluginServiceVaultTests
{
    private const string Origin = "https://service.example";
    private static void Commit(Action action) => action();
    private static Task Authorize(CancellationToken token) => Task.CompletedTask;
    private static Task<bool> Approve(PluginSurfaceSession surface, string name, string origin, CancellationToken token)
        => Task.FromResult(true);
    private static Task<PluginServiceBinding> Configure(PluginServiceVault vault, PluginSurfaceSession surface,
        string name = "模型服务", string origin = Origin) => vault.ConfigureAsync(surface, name, origin, Authorize, Commit, default);

    [TestMethod]
    public async Task ApprovalAndCredentialRotationSurviveRestartAndDeletionInvalidatesReference()
    {
        using var root = new TestRoot();
        var surface = Surface();
        int prompts = 0;
        Task<bool> Confirm(PluginSurfaceSession current, string name, string origin, CancellationToken token)
        {
            Assert.AreSame(surface, current);
            Assert.AreEqual(Origin, origin);
            prompts++;
            return Task.FromResult(true);
        }
        var first = new PluginServiceVault(root.Path, Confirm);
        var binding = await Configure(first, surface, origin: "HTTPS://SERVICE.EXAMPLE:443/");
        string reference = first.SetSecret(surface, binding.ServiceId, "token", "fictional-token-one", Commit);
        Assert.ThrowsExactly<PluginSurfacePolicyException>(() => first.SetSecret(surface, binding.ServiceId, "token", "非 ASCII", Commit));
        var second = new PluginServiceVault(root.Path, Confirm);
        var restarted = surface with { SurfaceToken = "second", Context = surface.Context! with { SessionGeneration = 2 } };
        Assert.AreEqual(binding, await Configure(second, restarted));
        Assert.AreEqual(1, prompts);
        Assert.IsTrue(second.ResolveSecret(restarted, binding.ServiceId, reference) == "fictional-token-one");
        Assert.AreEqual(reference, second.SetSecret(restarted, binding.ServiceId, "token", "fictional-token-two", Commit));
        Assert.IsTrue(first.ResolveSecret(surface, binding.ServiceId, reference) == "fictional-token-two");
        byte[] stored = File.ReadAllBytes(Directory.GetFiles(root.Path, "*.dpapi", SearchOption.AllDirectories).Single());
        Assert.IsFalse(stored.AsSpan().IndexOf("fictional-token-two"u8) >= 0);
        byte[] clear = ProtectedData.Unprotect(stored, Guid.ParseExact(surface.ProjectKey[6..], "N").ToByteArray(), DataProtectionScope.CurrentUser);
        try { Assert.IsTrue(clear.AsSpan().IndexOf("fictional-token-two"u8) >= 0); }
        finally { CryptographicOperations.ZeroMemory(clear); }
        second.DeleteSecret(restarted, binding.ServiceId, reference, Commit);
        Denied(() => first.ResolveSecret(surface, binding.ServiceId, reference));
        Assert.AreNotEqual(reference, first.SetSecret(surface, binding.ServiceId, "token", "fictional-token-new", Commit));
    }

    [TestMethod]
    public async Task ReferencesAreScopedToAWorkspacePluginInstallationAndExactService()
    {
        using var root = new TestRoot();
        var vault = new PluginServiceVault(root.Path, Approve);
        var surface = Surface();
        var service = await Configure(vault, surface);
        var other = await Configure(vault, surface, "第二服务", "http://127.0.0.1:8765");
        string reference = vault.SetSecret(surface, service.ServiceId, "token", "fictional-owner", Commit);
        Denied(() => vault.ResolveSecret(surface, other.ServiceId, reference));
        Denied(() => vault.DeleteSecret(surface, other.ServiceId, reference, Commit));
        foreach (var foreign in new[] { Surface(), surface with { PluginId = "other" }, surface with { InstallationId = "reinstalled" } })
        {
            Denied(() => vault.ResolveOrigin(foreign, service.ServiceId));
            Denied(() => vault.ResolveSecret(foreign, service.ServiceId, reference));
            Denied(() => vault.SetSecret(foreign, service.ServiceId, "token", "fictional-overwrite", Commit));
            Denied(() => vault.DeleteSecret(foreign, service.ServiceId, reference, Commit));
        }
        var changedOrigin = await Assert.ThrowsExactlyAsync<PluginSurfacePolicyException>(() =>
            Configure(vault, surface, origin: "https://service.example:444"));
        Assert.AreEqual("plugin_capability_invalid", changedOrigin.Code);
        Assert.AreEqual(Origin, vault.ResolveOrigin(surface, service.ServiceId));
        Assert.IsTrue(vault.ResolveSecret(surface, service.ServiceId, reference) == "fictional-owner");
    }

    [TestMethod]
    public async Task RejectionCancellationAndAuthorityLossDuringConfirmationDoNotPersistApproval()
    {
        using var root = new TestRoot();
        var surface = Surface();
        var denied = new PluginServiceVault(root.Path, (_, _, _, _) => Task.FromResult(false));
        var error = await Assert.ThrowsExactlyAsync<PluginSurfacePolicyException>(() => Configure(denied, surface));
        Assert.AreEqual("plugin_cancel_requested", error.Code);
        using var cancel = new CancellationTokenSource();
        var cancelled = new PluginServiceVault(root.Path, (_, _, _, _) => { cancel.Cancel(); return Task.FromResult(true); });
        await Assert.ThrowsExactlyAsync<OperationCanceledException>(() =>
            cancelled.ConfigureAsync(surface, "local", Origin, Authorize, Commit, cancel.Token));
        var approved = new PluginServiceVault(root.Path, Approve);
        static PluginSurfacePolicyException Stale() => new("plugin_session_stale", "已失效。");
        await Assert.ThrowsExactlyAsync<PluginSurfacePolicyException>(() =>
            approved.ConfigureAsync(surface, "local", Origin, _ => throw Stale(), Commit, default));
        await Assert.ThrowsExactlyAsync<PluginSurfacePolicyException>(() =>
            approved.ConfigureAsync(surface, "local", Origin, Authorize, _ => throw Stale(), default));
        Assert.IsFalse(Directory.EnumerateFileSystemEntries(root.Path).Any());
    }

    [TestMethod]
    public async Task ConcurrentApprovalPromptsOnceAndConcurrentUpdatesKeepBothCredentials()
    {
        using var root = new TestRoot();
        var surface = Surface();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        int prompts = 0;
        var vault = new PluginServiceVault(root.Path, (_, _, _, _) =>
        {
            Interlocked.Increment(ref prompts);
            entered.TrySetResult();
            return resume.Task;
        });
        var first = Configure(vault, surface);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(10));
        var second = Configure(vault, surface);
        resume.SetResult(true);
        var services = await Task.WhenAll(first, second);
        Assert.AreEqual(1, prompts);
        Assert.AreEqual(services[0], services[1]);
        string id = services[0].ServiceId;
        var otherInstance = new PluginServiceVault(root.Path, Approve);
        var refs = await Task.WhenAll(
            Task.Run(() => vault.SetSecret(surface, id, "a", "fictional-a", Commit)),
            Task.Run(() => otherInstance.SetSecret(surface, id, "b", "fictional-b", Commit)));
        Assert.IsTrue(vault.ResolveSecret(surface, id, refs[0]) == "fictional-a");
        Assert.IsTrue(vault.ResolveSecret(surface, id, refs[1]) == "fictional-b");
    }

    [TestMethod]
    public void OnlyHttpOriginsReachThePrompt()
    {
        foreach (string invalid in new[] { "file:///tmp", "https://u@a.test", "https://@a.test",
            "https://a.test/path", "https://a.test/../", "https://a.test/?", "https://a.test/#",
            @"https://a.test\b.test", " https://a.test", "http://[fe80::1%251]" })
            Denied(() => PluginServiceVault.CanonicalOrigin(invalid));
        Assert.AreEqual("http://[::1]:4567", PluginServiceVault.CanonicalOrigin("http://[::1]:4567/"));
        Assert.AreEqual("https://xn--bcher-kva.example", PluginServiceVault.CanonicalOrigin("https://bücher.example"));
    }

    private static PluginSurfaceSession Surface()
    {
        string key = "local:" + Guid.NewGuid().ToString("N");
        var uri = new Uri("https://plugin.example/");
        return new("surface", key, "fixture", new PluginPackageRevision("fixture", "", "plugin.example", uri), uri, "", "")
        { Context = new PluginProjectContext(key, "revision", 1), InstallationId = "installed", InstallationRevision = 1 };
    }

    private static void Denied(Action action) =>
        Assert.AreEqual("plugin_capability_invalid", Assert.ThrowsExactly<PluginSurfacePolicyException>(action).Code);

    private sealed class TestRoot : IDisposable
    {
        public string Path { get; } = Directory.CreateTempSubdirectory("vibetable-test-vault-").FullName;
        public void Dispose()
        {
            string store = System.IO.Path.Combine(Path, "plugin-services");
            if (Directory.Exists(store))
            {
                foreach (var file in Directory.GetFiles(store)) File.Delete(file);
                Directory.Delete(store);
            }
            Directory.Delete(Path);
        }
    }
}
