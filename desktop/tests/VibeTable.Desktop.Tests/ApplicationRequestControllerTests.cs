using System.Net;
using System.Text.Json;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class ApplicationRequestControllerTests
{
    [TestMethod]
    public async Task InvalidApplicationRequestsFailBeforeProvidersOrLifecycleEffects()
    {
        using var fixture = new AppPreferencesFixture();
        var sink = new FakeWebReplySink();
        var host = new FakeApplicationRequestHost();
        using var controller = Controller(fixture, sink, host);
        await controller.DispatchAsync(Request("update.check", "[]"));
        await controller.DispatchAsync(Request("dailyQuote.fetch", "{}"));
        await controller.DispatchAsync(Request("application.raw", "{}"));
        CollectionAssert.AreEqual(new[] { "UPDATE_BAD_PAYLOAD", "DAILY_QUOTE_BAD_PAYLOAD", "UNKNOWN_TYPE" },
            sink.Replies.Select(FailureCode).ToArray());
        Assert.IsEmpty(fixture.Events);
        Assert.AreEqual(0, host.RequestExitCalls);
    }

    [TestMethod]
    public void HandlesOnlyUpdatesAndQuotesAfterSettingsMovedToTheirOwnAdapter()
    {
        foreach (string type in new[] { "update.check", "update.install", "dailyQuote.fetch" })
            Assert.IsTrue(ApplicationRequestController.Handles(type), type);
        foreach (string type in new[] { "appPreferences.get", "appPreferences.update", "application.raw", "workspace.v2.request" })
            Assert.IsFalse(ApplicationRequestController.Handles(type), type);
    }

    [TestMethod]
    public async Task UpdateCheckReadFailureKeepsStableErrorAndSafeDiagnostics()
    {
        using var fixture = new AppPreferencesFixture();
        fixture.Store.ThrowOnRead = true;
        var sink = new FakeWebReplySink();
        var host = new FakeApplicationRequestHost();
        using var controller = Controller(fixture, sink, host);
        await controller.DispatchAsync(Request("update.check", "{}"));
        Assert.AreEqual("UPDATE_CHECK_FAILED", FailureCode(sink.Replies.Single()));
        CollectionAssert.AreEqual(new[] { "Release update check failed; exception=IOException" }, host.Traces);
        CollectionAssert.AreEqual(new[] { "read" }, fixture.Events);
    }

    [TestMethod]
    public async Task UpdateCheckRefreshesTheSameCurrentOwnerWithoutApplyingNativeEffects()
    {
        using var fixture = new AppPreferencesFixture();
        fixture.Store.Seed(new PersistedAppPreferences(true, "direct", null, "dark"));
        using var http = new HttpClient(new EmptyReleasesHandler());
        var updates = new ReleaseUpdateCoordinator(fixture.Path, "1.0.0",
            new GitHubReleaseUpdateClient(http), new ReleasePackageStager(), installationEnabled: false);
        var sink = new FakeWebReplySink();
        using var controller = Controller(fixture, sink, new FakeApplicationRequestHost(), updates);
        await controller.DispatchAsync(Request("update.check", "{}"));
        Assert.AreEqual("update.check", sink.Replies.Single().Type);
        Assert.AreSame(fixture.UseCases.CurrentPreferences, controller.CurrentPreferences);
        Assert.AreEqual("dark", controller.CurrentPreferences.Theme);
        CollectionAssert.AreEqual(new[] { "read", "startup.read" }, fixture.Events);
    }

    [TestMethod]
    public async Task CompleteDownloadReportsItsInstallRequestButRejectedDigestNeverRequestsExit()
    {
        using var preferences = new AppPreferencesFixture();
        string install = Path.Combine(Path.GetDirectoryName(preferences.Path)!, "app");
        Directory.CreateDirectory(install);
        File.WriteAllText(Path.Combine(install, "release.json"),
            """{"product":"VibeTable","platform":"windows","architecture":"x64","version":"1.0.0"}""");
        using var server = new HttpClient(new ChangedArchiveHandler());
        var updates = new ReleaseUpdateCoordinator(install, "1.0.0",
            new GitHubReleaseUpdateClient(server), new ReleasePackageStager(server));
        var sink = new FakeWebReplySink();
        var host = new FakeApplicationRequestHost();
        using var controller = Controller(preferences, sink, host, updates);

        await controller.DispatchAsync(Request("update.check", "{}"));
        var installRequest = Request("update.install", "{}");
        await controller.DispatchAsync(installRequest);

        var replies = sink.Replies;
        var progress = replies.Where(reply => reply.Type == "update.downloadProgress")
            .Select(reply => JsonSerializer.SerializeToElement(reply.Payload)).ToList();
        Assert.AreEqual(0L, progress.First().GetProperty("downloadedBytes").GetInt64());
        Assert.AreEqual(3L, progress.Last().GetProperty("downloadedBytes").GetInt64());
        foreach (var sample in progress)
        {
            Assert.AreEqual(installRequest.RequestId, sample.GetProperty("requestId").GetString());
            Assert.AreEqual(3L, sample.GetProperty("totalBytes").GetInt64());
        }
        Assert.AreEqual(installRequest.RequestId, replies.Last().RequestId);
        Assert.AreEqual("UPDATE_DOWNLOAD_DIGEST_MISMATCH", FailureCode(replies.Last()));
        Assert.AreEqual(0, host.RequestExitCalls);
    }

    private sealed class ChangedArchiveHandler : HttpMessageHandler
    {
        private const string Asset = "VibeTable-v1.1.0-win-x64.zip";
        private static readonly string Digest = new('0', 64);

        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request, CancellationToken cancellationToken)
        {
            string path = request.RequestUri!.AbsolutePath;
            HttpContent content = path switch
            {
                _ when path.EndsWith("/archive", StringComparison.Ordinal) => new ByteArrayContent([1, 2, 3]),
                _ when path.EndsWith("/checksum", StringComparison.Ordinal) => new StringContent($"{Digest}  {Asset}\n"),
                "/repos/FelixJI/VibeTable/releases" => new StringContent(JsonSerializer.Serialize(new[]
                {
                    new
                    {
                        tag_name = "v1.1.0", published_at = "2026-01-01T00:00:00Z",
                        assets = new[]
                        {
                            new { name = Asset, state = "uploaded", size = 3, digest = "sha256:" + Digest,
                                browser_download_url = "https://github.com/archive" },
                            new { name = Asset + ".sha256", state = "uploaded", size = 93, digest = "",
                                browser_download_url = "https://github.com/checksum" },
                        },
                    },
                })),
                _ => throw new InvalidOperationException(path),
            };
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = content });
        }
    }

    private static ApplicationRequestController Controller(AppPreferencesFixture fixture,
        IWebReplySink sink, IApplicationRequestHost host, ReleaseUpdateCoordinator? updates = null)
        => new(sink, host, fixture.UseCases,
            updates ?? new ReleaseUpdateCoordinator(fixture.Path, "1.0.0", installationEnabled: false),
            new DailyQuoteHostClient());

    private static RoutedWebRequest Request(string type, string raw)
    {
        using JsonDocument document = JsonDocument.Parse(raw);
        return new(type, "request-" + type, document.RootElement.Clone(), string.Empty);
    }

    private static string? FailureCode(FakeWebReplySink.Reply reply)
        => JsonSerializer.SerializeToElement(reply.Payload).GetProperty("code").GetString();

    private sealed class FakeApplicationRequestHost : IApplicationRequestHost
    {
        public int RequestExitCalls { get; private set; }
        public List<string> Traces { get; } = [];
        public void RequestExit() => RequestExitCalls++;
        public void Trace(string message) => Traces.Add(message);
    }

    private sealed class EmptyReleasesHandler : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("[]") });
    }
}
