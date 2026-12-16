using System.IO.Compression;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using VibeTable.Desktop.Services;
using VibeTable.Contracts;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class ReleaseUpdateServiceTests
{
    private string? _root;

    [TestCleanup]
    public void Cleanup()
    {
        if (_root is not null && Directory.Exists(_root))
        {
            Directory.Delete(_root, recursive: true);
        }
    }

    [TestMethod]
    public async Task ClientSelectsHighestSemanticVersionAndBuildsRangeNotes()
    {
        byte[] package = Encoding.UTF8.GetBytes("package");
        string digest = Convert.ToHexString(SHA256.HashData(package)).ToLowerInvariant();
        string json = $$"""
            [
              {"tag_name":"v1.2.0","name":"March","body":"one","html_url":"https://github.com/FelixJI/VibeTable/releases/tag/v1.2.0","draft":false,"prerelease":false,"published_at":"2026-03-01T00:00:00Z","assets":[]},
              {"tag_name":"v1.10.0","name":"October","body":"two","html_url":"https://github.com/FelixJI/VibeTable/releases/tag/v1.10.0","draft":false,"prerelease":false,"published_at":"2026-10-01T00:00:00Z","assets":[{"name":"VibeTable-v1.10.0-win-x64.zip","state":"uploaded","size":{{package.Length}},"digest":"sha256:{{digest}}","browser_download_url":"https://github.com/FelixJI/VibeTable/releases/download/v1.10.0/VibeTable-v1.10.0-win-x64.zip"},{"name":"VibeTable-v1.10.0-win-x64.zip.sha256","state":"uploaded","size":100,"digest":null,"browser_download_url":"https://github.com/FelixJI/VibeTable/releases/download/v1.10.0/VibeTable-v1.10.0-win-x64.zip.sha256"}]},
              {"tag_name":"v2.0.0","name":"Preview","body":"skip","html_url":"https://github.com/FelixJI/VibeTable/releases/tag/v2.0.0","draft":false,"prerelease":true,"published_at":"2026-11-01T00:00:00Z","assets":[]},
              {"tag_name":"v1.0.0","name":"Current","body":"current","html_url":"https://github.com/FelixJI/VibeTable/releases/tag/v1.0.0","draft":false,"prerelease":false,"published_at":"2026-01-01T00:00:00Z","assets":[]}
            ]
            """;
        using var http = new HttpClient(new DelegateHandler((request, _) =>
        {
            Assert.AreEqual(GitHubReleaseUpdateClient.ReleasesUri, request.RequestUri);
            return JsonResponse(json);
        }));
        var client = new GitHubReleaseUpdateClient(http);

        ReleaseUpdateCandidate? candidate = await client.CheckAsync(
            "1.0.0",
            AppSettingsUpdateProxyOption.GhproxyNet,
            null,
            CancellationToken.None);

        Assert.IsNotNull(candidate);
        Assert.AreEqual("1.10.0", candidate.Version.ToString());
        Assert.StartsWith("https://ghproxy.net/https://github.com/", candidate.DownloadUri.AbsoluteUri);
        Assert.StartsWith("https://ghproxy.net/https://github.com/", candidate.ChecksumUri.AbsoluteUri);
        CollectionAssert.AreEqual(
            new[] { "1.10.0", "1.2.0" },
            candidate.Releases.Select(item => item.Version).ToArray());
        Assert.IsFalse(candidate.NotesTruncated);
    }

    [TestMethod]
    public async Task ClientRejectsReleaseAssetWithoutGitHubDigest()
    {
        const string json = """
            [{"tag_name":"v1.1.0","name":"bad","body":"","html_url":"https://github.com/FelixJI/VibeTable/releases/tag/v1.1.0","draft":false,"prerelease":false,"published_at":"2026-01-01T00:00:00Z","assets":[{"name":"VibeTable-v1.1.0-win-x64.zip","state":"uploaded","size":4,"digest":null,"browser_download_url":"https://github.com/FelixJI/VibeTable/releases/download/v1.1.0/VibeTable-v1.1.0-win-x64.zip"}]}]
            """;
        using var http = new HttpClient(new DelegateHandler((_, _) => JsonResponse(json)));
        var client = new GitHubReleaseUpdateClient(http);

        ReleaseUpdateException exception = await Assert.ThrowsExactlyAsync<ReleaseUpdateException>(
            () => client.CheckAsync(
                "1.0.0",
                AppSettingsUpdateProxyOption.Direct,
                null,
                CancellationToken.None));

        Assert.AreEqual("UPDATE_ASSET_INVALID", exception.Code);
    }

    [TestMethod]
    public async Task ClientRejectsReleaseWithoutSameChannelChecksumAsset()
    {
        byte[] package = Encoding.UTF8.GetBytes("package");
        string digest = Convert.ToHexString(SHA256.HashData(package)).ToLowerInvariant();
        string json = $$"""
            [{"tag_name":"v1.1.0","name":"missing checksum","body":"","html_url":"https://github.com/FelixJI/VibeTable/releases/tag/v1.1.0","draft":false,"prerelease":false,"published_at":"2026-01-01T00:00:00Z","assets":[{"name":"VibeTable-v1.1.0-win-x64.zip","state":"uploaded","size":{{package.Length}},"digest":"sha256:{{digest}}","browser_download_url":"https://github.com/FelixJI/VibeTable/releases/download/v1.1.0/VibeTable-v1.1.0-win-x64.zip"}]}]
            """;
        using var http = new HttpClient(new DelegateHandler((_, _) => JsonResponse(json)));
        var client = new GitHubReleaseUpdateClient(http);

        ReleaseUpdateException exception = await Assert.ThrowsExactlyAsync<ReleaseUpdateException>(
            () => client.CheckAsync(
                "1.0.0",
                AppSettingsUpdateProxyOption.GhproxyNet,
                null,
                CancellationToken.None));

        Assert.AreEqual("UPDATE_CHECKSUM_ASSET_INVALID", exception.Code);
    }

    [TestMethod]
    public async Task ClientReturnsNoCandidateWhenCurrentVersionIsLatest()
    {
        const string json = """
            [{"tag_name":"v1.0.0","name":"Current","body":"","html_url":"https://github.com/FelixJI/VibeTable/releases/tag/v1.0.0","draft":false,"prerelease":false,"published_at":"2026-01-01T00:00:00Z","assets":[]}]
            """;
        using var http = new HttpClient(new DelegateHandler((_, _) => JsonResponse(json)));
        var client = new GitHubReleaseUpdateClient(http);

        ReleaseUpdateCandidate? candidate = await client.CheckAsync(
            "1.0.0",
            AppSettingsUpdateProxyOption.Direct,
            null,
            CancellationToken.None);

        Assert.IsNull(candidate);
    }

    [TestMethod]
    public async Task CoordinatorDisablesInstallForDevelopmentAndTestHosts()
    {
        const string json = """
            [{"tag_name":"v1.0.0","name":"Current","body":"","html_url":"https://github.com/FelixJI/VibeTable/releases/tag/v1.0.0","draft":false,"prerelease":false,"published_at":"2026-01-01T00:00:00Z","assets":[]}]
            """;
        using var http = new HttpClient(new DelegateHandler((_, _) => JsonResponse(json)));
        var coordinator = new ReleaseUpdateCoordinator(
            Root(),
            "1.0.0",
            new GitHubReleaseUpdateClient(http),
            new ReleasePackageStager(),
            installationEnabled: false);

        ReleaseUpdateCheckResult result = await coordinator.CheckAsync(
            AppPreferences.Default,
            CancellationToken.None);
        ReleaseUpdateException exception = await Assert.ThrowsExactlyAsync<ReleaseUpdateException>(
            () => coordinator.LaunchUpdateAsync(CancellationToken.None));

        Assert.IsFalse(result.CanInstall);
        StringAssert.Contains(result.InstallUnavailableReason, "开发或测试模式");
        Assert.AreEqual("UPDATE_INSTALL_DISABLED", exception.Code);
    }

    [TestMethod]
    public async Task CoordinatorPreventsConcurrentInstallationAndReleasesAdmissionAfterCancellationOrFailure()
    {
        string digest = new('a', 64);
        string json = $$"""
            [{"tag_name":"v1.1.0","name":"Update","published_at":"2026-01-01T00:00:00Z","html_url":"https://github.com/FelixJI/VibeTable/releases/tag/v1.1.0","draft":false,"prerelease":false,"assets":[
                {"name":"VibeTable-v1.1.0-win-x64.zip","state":"uploaded","size":10,"digest":"sha256:{{digest}}","browser_download_url":"https://github.com/download/archive"},
                {"name":"VibeTable-v1.1.0-win-x64.zip.sha256","state":"uploaded","size":90,"browser_download_url":"https://github.com/download/checksum"}]}]
            """;
        using var releaseHttp = new HttpClient(new DelegateHandler((_, _) => JsonResponse(json)));
        using var stalled = new StalledChecksumHandler();
        using var stageHttp = new HttpClient(stalled);
        var coordinator = new ReleaseUpdateCoordinator(
            CreateInstalledPackage("1.0.0"), "1.0.0",
            new GitHubReleaseUpdateClient(releaseHttp), new ReleasePackageStager(stageHttp));
        var available = await coordinator.CheckAsync(AppPreferences.Default, CancellationToken.None);
        Assert.IsTrue(available.UpdateAvailable && available.CanInstall);
        using var cancellation = new CancellationTokenSource();
        Task first = coordinator.LaunchUpdateAsync(cancellation.Token);
        await stalled.Started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        ReleaseUpdateException duplicate = await Assert.ThrowsExactlyAsync<ReleaseUpdateException>(
            () => coordinator.LaunchUpdateAsync(CancellationToken.None));
        Assert.AreEqual("UPDATE_INSTALL_IN_PROGRESS", duplicate.Code);
        cancellation.Cancel();
        await Assert.ThrowsAsync<OperationCanceledException>(() => first);

        Assert.IsEmpty(Directory.GetDirectories(Root(), ".VibeTable.Next.update-*"));
        for (int attempt = 0; attempt < 2; attempt++)
        {
            ReleaseUpdateException failure = await Assert.ThrowsExactlyAsync<ReleaseUpdateException>(
                () => coordinator.LaunchUpdateAsync(CancellationToken.None));
            Assert.AreEqual("UPDATE_CHECKSUM_DOWNLOAD_FAILED", failure.Code);
            Assert.IsEmpty(Directory.GetDirectories(Root(), ".VibeTable.Next.update-*"));
        }
    }

    private sealed class StalledChecksumHandler : HttpMessageHandler
    {
        public TaskCompletionSource Started { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request, CancellationToken cancellationToken)
        {
            if (Started.TrySetResult())
            {
                await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
            }
            return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable);
        }
    }

    [TestMethod]
    public void ProxyRewritingRequiresHttpsAndKeepsGitHubAsTheSourceUrl()
    {
        var direct = new Uri(
            "https://github.com/FelixJI/VibeTable/releases/download/v1.1.0/package.zip");

        Uri proxied = UpdateDownloadProxy.Rewrite(
            direct,
            AppSettingsUpdateProxyOption.Custom,
            "https://proxy.example/base");

        Assert.AreEqual(
            "https://proxy.example/base/https://github.com/FelixJI/VibeTable/releases/download/v1.1.0/package.zip",
            proxied.AbsoluteUri);
        ReleaseUpdateException exception = Assert.ThrowsExactly<ReleaseUpdateException>(() =>
            UpdateDownloadProxy.Rewrite(
                direct,
                AppSettingsUpdateProxyOption.Custom,
                "http://proxy.example/"));
        Assert.AreEqual("UPDATE_PROXY_INVALID", exception.Code);
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task StagerVerifiesDigestAndPackageIdentity(bool mirrorUnavailable)
    {
        byte[] archive = CreatePackageArchive("1.1.0");
        string digest = Convert.ToHexString(SHA256.HashData(archive)).ToLowerInvariant();
        string installRoot = CreateInstalledPackage("1.0.0");
        using var http = new HttpClient(new DelegateHandler((request, _) =>
            request.RequestUri!.Host == "mirror.example" ? new HttpResponseMessage(HttpStatusCode.BadGateway) :
            new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = request.RequestUri!.AbsoluteUri.EndsWith(".sha256", StringComparison.Ordinal)
                    ? new StringContent($"{digest}  VibeTable-v1.1.0-win-x64.zip\n", Encoding.UTF8)
                    : new StreamContent(new ChunkedArchiveStream(archive)),
            }));
        var stager = new ReleasePackageStager(http);
        var candidate = new ReleaseUpdateCandidate(
            new StableReleaseVersion(1, 1, 0),
            "VibeTable-v1.1.0-win-x64.zip",
            new Uri("https://github.com/update.zip"),
            new Uri("https://github.com/update.zip.sha256"),
            digest,
            archive.Length,
            "https://github.com/release",
            [],
            false);

        if (mirrorUnavailable)
        {
            candidate = candidate with
            {
                DownloadRoutes =
                [
                    new("mirror", new Uri("https://mirror.example/update.zip"),
                        new Uri("https://mirror.example/update.zip.sha256")),
                    new("direct", candidate.DownloadUri, candidate.ChecksumUri),
                ],
                DownloadUri = new Uri("https://mirror.example/update.zip"),
                ChecksumUri = new Uri("https://mirror.example/update.zip.sha256"),
            };
        }

        var received = new List<long>();
        string planPath = await stager.StageAsync(
            candidate,
            installRoot,
            "1.0.0",
            123,
            CancellationToken.None,
            (bytes, size) =>
            {
                Assert.AreEqual(archive.LongLength, size);
                received.Add(bytes);
            });
        Assert.AreEqual(0L, received[0]);
        Assert.IsTrue(received.Count > 2);
        Assert.AreEqual(archive.LongLength, received[^1]);
        CollectionAssert.AreEqual(received.Distinct().Order().ToArray(), received.ToArray());
        UpdateApplyPlan plan = UpdateProcessCommand.ReadAndValidatePlan(planPath);

        Assert.AreEqual("1.1.0", plan.TargetVersion);
        Assert.IsTrue(File.Exists(Path.Combine(plan.SourceRoot, "VibeTable.Next.exe")));
        Assert.AreEqual("user", File.ReadAllText(Path.Combine(installRoot, "user-data.db")));
    }

    [TestMethod]
    [DataRow(true)]
    [DataRow(false)]
    public async Task StagerTimesOutWhileReadingResponseBodiesAndCanRetry(bool stallChecksum)
    {
        byte[] archive = CreatePackageArchive("1.1.0");
        string digest = Convert.ToHexString(SHA256.HashData(archive)).ToLowerInvariant();
        var candidate = new ReleaseUpdateCandidate(
            new StableReleaseVersion(1, 1, 0), "VibeTable-v1.1.0-win-x64.zip",
            new Uri("https://github.com/update.zip"), new Uri("https://github.com/update.zip.sha256"),
            digest, archive.Length, "https://github.com/release", [], false);
        var stalled = new StalledBodyStream(stallChecksum ? 100 : archive.Length);
        bool firstAttempt = true;
        using var http = new HttpClient(new DelegateHandler((request, _) =>
        {
            bool checksum = request.RequestUri == candidate.ChecksumUri;
            HttpContent content = firstAttempt && checksum == stallChecksum
                ? new StreamContent(stalled)
                : checksum ? new StringContent($"{digest}  {candidate.AssetName}\n") : new ByteArrayContent(archive);
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = content };
        }));
        var clock = new ManualTimeProvider();
        var stager = new ReleasePackageStager(http, clock);
        string installRoot = CreateInstalledPackage("1.0.0");
        Task<string> transfer = stager.StageAsync(candidate, installRoot, "1.0.0", 123, CancellationToken.None);
        await stalled.Reading.Task.WaitAsync(TimeSpan.FromSeconds(5));
        clock.Advance(TimeSpan.FromMinutes(30));
        ReleaseUpdateException timeout = await Assert.ThrowsExactlyAsync<ReleaseUpdateException>(
            () => transfer.WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.AreEqual("UPDATE_DOWNLOAD_TIMEOUT", timeout.Code);
        Assert.IsEmpty(Directory.GetDirectories(Root(), ".VibeTable.Next.update-*"));

        firstAttempt = false;
        string plan = await stager.StageAsync(candidate, installRoot, "1.0.0", 123, CancellationToken.None);
        Assert.AreEqual("1.1.0", UpdateProcessCommand.ReadAndValidatePlan(plan).TargetVersion);
    }

    private sealed class StalledBodyStream(int size) : MemoryStream(new byte[size])
    {
        public TaskCompletionSource Reading { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            Reading.TrySetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
            return 0;
        }
    }

    [TestMethod]
    [DataRow("http", "UPDATE_DOWNLOAD_FAILED")]
    [DataRow("length", "UPDATE_DOWNLOAD_SIZE_MISMATCH")]
    [DataRow("truncated", "UPDATE_DOWNLOAD_SIZE_MISMATCH")]
    [DataRow("oversize", "UPDATE_DOWNLOAD_SIZE_MISMATCH")]
    [DataRow("digest", "UPDATE_DOWNLOAD_DIGEST_MISMATCH")]
    [DataRow("retainedEvidence", "UPDATE_DOWNLOAD_DIGEST_MISMATCH")]
    [DataRow("checksumEncoding", "UPDATE_CHECKSUM_INVALID")]
    [DataRow("checksumLength", "UPDATE_CHECKSUM_INVALID")]
    [DataRow("checksumStream", "UPDATE_CHECKSUM_INVALID")]
    public async Task BrokenTransferOnlyDiscardsItsOwnDownloadAndARetryStagesSuccessfully(
        string failure, string expectedCode)
    {
        byte[] package = CreatePackageArchive("1.1.0");
        string digest = Convert.ToHexString(SHA256.HashData(package)).ToLowerInvariant();
        var candidate = new ReleaseUpdateCandidate(
            new StableReleaseVersion(1, 1, 0), "VibeTable-v1.1.0-win-x64.zip",
            new Uri("https://github.com/package.zip"), new Uri("https://github.com/package.zip.sha256"),
            digest, package.Length, "https://github.com/release", [], false);
        string target = CreateInstalledPackage("1.0.0");
        string otherStage = Path.Combine(Root(), ".VibeTable.Next.update-earlier", "backup");
        Directory.CreateDirectory(otherStage);
        string previousBackup = Path.Combine(otherStage, "release.json");
        File.WriteAllText(previousBackup, ReleaseJson("0.9.0"));
        bool retry = false;
        using var http = new HttpClient(new DelegateHandler((request, _) =>
        {
            if (request.RequestUri == candidate.ChecksumUri)
            {
                HttpContent checksum = (retry ? "" : failure) switch
                {
                    "checksumEncoding" => new ByteArrayContent([0xff]),
                    "checksumLength" => new ByteArrayContent(new byte[4097]),
                    "checksumStream" => new StreamContent(new UnmeasuredStream(new byte[4097])),
                    _ => new StringContent($"{digest}  {candidate.AssetName}\n"),
                };
                return new HttpResponseMessage(HttpStatusCode.OK) { Content = checksum };
            }
            if (!retry && failure == "http") return new HttpResponseMessage(HttpStatusCode.BadGateway);
            HttpContent body = (retry ? "" : failure) switch
            {
                "length" => new ByteArrayContent(package[..^1]),
                "truncated" => new StreamContent(new UnmeasuredStream(package[..^1])),
                "oversize" => new StreamContent(new UnmeasuredStream([.. package, 0])),
                "digest" or "retainedEvidence" => new ByteArrayContent(new byte[package.Length]),
                _ => new ByteArrayContent(package),
            };
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = body };
        }));
        var stager = new ReleasePackageStager(http);
        string? retained = null;
        void KeepEvidence(long receivedBytes, long totalBytes)
        {
            if (failure != "retainedEvidence" || receivedBytes != totalBytes) return;
            string stage = Directory.GetDirectories(Root(), ".VibeTable.Next.update-1.1.0-*").Single();
            retained = Path.Combine(stage, "diagnostics.txt");
            File.WriteAllText(retained, "existing evidence");
        }
        ReleaseUpdateException exception = await Assert.ThrowsExactlyAsync<ReleaseUpdateException>(
            () => stager.StageAsync(candidate, target, "1.0.0", 123, CancellationToken.None, KeepEvidence));
        Assert.AreEqual(expectedCode, exception.Code);
        if (failure == "retainedEvidence")
        {
            Assert.IsNotNull(retained);
            Assert.AreEqual("existing evidence", File.ReadAllText(retained));
            Assert.IsFalse(File.Exists(Path.Combine(Path.GetDirectoryName(retained)!, "package.zip")));
        }
        int retainedStages = retained is null ? 1 : 2;
        Assert.HasCount(retainedStages, Directory.GetDirectories(Root(), ".VibeTable.Next.update-*"));
        Assert.AreEqual(ReleaseJson("0.9.0"), File.ReadAllText(previousBackup));
        Assert.AreEqual("old", File.ReadAllText(Path.Combine(target, "VibeTable.Next.exe")));
        Assert.AreEqual("user", File.ReadAllText(Path.Combine(target, "user-data.db")));

        retry = true;
        string plan = await stager.StageAsync(candidate, target, "1.0.0", 123, CancellationToken.None);
        Assert.AreEqual("1.1.0", UpdateProcessCommand.ReadAndValidatePlan(plan).TargetVersion);
        Assert.HasCount(retainedStages + 1, Directory.GetDirectories(Root(), ".VibeTable.Next.update-*"));
    }

    private sealed class UnmeasuredStream(byte[] bytes) : MemoryStream(bytes)
    {
        public override bool CanSeek => false;
    }

    [TestMethod]
    public async Task StagerRejectsChecksumThatDisagreesWithGitHubDigest()
    {
        byte[] archive = CreatePackageArchive("1.1.0");
        string digest = Convert.ToHexString(SHA256.HashData(archive)).ToLowerInvariant();
        string installRoot = CreateInstalledPackage("1.0.0");
        using var http = new HttpClient(new DelegateHandler((request, _) =>
            new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = request.RequestUri!.AbsoluteUri.EndsWith(".sha256", StringComparison.Ordinal)
                    ? new StringContent($"{new string('0', 64)}  VibeTable-v1.1.0-win-x64.zip\n", Encoding.UTF8)
                    : new StreamContent(new ChunkedArchiveStream(archive)),
            }));
        var stager = new ReleasePackageStager(http);
        var candidate = new ReleaseUpdateCandidate(
            new StableReleaseVersion(1, 1, 0),
            "VibeTable-v1.1.0-win-x64.zip",
            new Uri("https://github.com/update.zip"),
            new Uri("https://github.com/update.zip.sha256"),
            digest,
            archive.Length,
            "https://github.com/release",
            [],
            false);

        ReleaseUpdateException exception = await Assert.ThrowsExactlyAsync<ReleaseUpdateException>(
            () => stager.StageAsync(candidate, installRoot, "1.0.0", 123, CancellationToken.None));

        Assert.AreEqual("UPDATE_CHECKSUM_DIGEST_MISMATCH", exception.Code);
    }

    [TestMethod]
    public async Task StagerRejectsChecksumForAnotherArchiveName()
    {
        byte[] archive = CreatePackageArchive("1.1.0");
        string digest = Convert.ToHexString(SHA256.HashData(archive)).ToLowerInvariant();
        string installRoot = CreateInstalledPackage("1.0.0");
        using var http = new HttpClient(new DelegateHandler((request, _) =>
            new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = request.RequestUri!.AbsoluteUri.EndsWith(".sha256", StringComparison.Ordinal)
                    ? new StringContent($"{digest}  another.zip\n", Encoding.UTF8)
                    : new StreamContent(new ChunkedArchiveStream(archive)),
            }));
        var stager = new ReleasePackageStager(http);
        var candidate = new ReleaseUpdateCandidate(
            new StableReleaseVersion(1, 1, 0),
            "VibeTable-v1.1.0-win-x64.zip",
            new Uri("https://github.com/update.zip"),
            new Uri("https://github.com/update.zip.sha256"),
            digest,
            archive.Length,
            "https://github.com/release",
            [],
            false);

        ReleaseUpdateException exception = await Assert.ThrowsExactlyAsync<ReleaseUpdateException>(
            () => stager.StageAsync(candidate, installRoot, "1.0.0", 123, CancellationToken.None));

        Assert.AreEqual("UPDATE_CHECKSUM_INVALID", exception.Code);
    }

    [TestMethod]
    public void ApplyReplacesOnlyOwnedEntriesAndPreservesUnknownUserFiles()
    {
        string target = CreateInstalledPackage("1.0.0");
        string stage = Path.Combine(Path.GetDirectoryName(target)!, ".VibeTable.Next.update-test");
        string source = Path.Combine(stage, "package", "VibeTable");
        CreatePackageTree(source, "1.1.0", "new");
        var plan = new UpdateApplyPlan(
            1,
            target,
            source,
            stage,
            123,
            "1.0.0",
            "1.1.0",
            new string('a', 64));

        UpdateProcessCommand.ApplyPackageOwnedFiles(plan);

        Assert.AreEqual("new", File.ReadAllText(Path.Combine(target, "VibeTable.Next.exe")));
        Assert.AreEqual("user", File.ReadAllText(Path.Combine(target, "user-data.db")));
        Assert.AreEqual(
            "old",
            File.ReadAllText(Path.Combine(stage, "backup", "VibeTable.Next.exe")));
    }

    [TestMethod]
    public void ApplyRollsBackOwnedEntriesWhenNewPackageIsIncomplete()
    {
        string target = CreateInstalledPackage("1.0.0");
        string stage = Path.Combine(Path.GetDirectoryName(target)!, ".VibeTable.Next.update-rollback");
        string source = Path.Combine(stage, "package", "VibeTable");
        Directory.CreateDirectory(source);
        File.WriteAllText(Path.Combine(source, "VibeTable.Next.exe"), "new");
        File.WriteAllText(Path.Combine(source, "release.json"), ReleaseJson("1.1.0"));
        var plan = new UpdateApplyPlan(
            1,
            target,
            source,
            stage,
            123,
            "1.0.0",
            "1.1.0",
            new string('b', 64));

        Assert.ThrowsExactly<ReleaseUpdateException>(() =>
            UpdateProcessCommand.ApplyPackageOwnedFiles(plan));

        Assert.AreEqual("old", File.ReadAllText(Path.Combine(target, "VibeTable.Next.exe")));
        Assert.AreEqual("user", File.ReadAllText(Path.Combine(target, "user-data.db")));
        Assert.IsTrue(Directory.Exists(Path.Combine(target, "resources")));
    }

    [TestMethod]
    public void ApplyRejectsIncompleteCurrentPackageBeforeCreatingBackup()
    {
        string target = CreateInstalledPackage("1.0.0");
        Directory.Delete(Path.Combine(target, "resources"), recursive: true);
        string stage = Path.Combine(
            Path.GetDirectoryName(target)!,
            ".VibeTable.Next.update-incomplete-current");
        string source = Path.Combine(stage, "package", "VibeTable");
        CreatePackageTree(source, "1.1.0", "new");
        var plan = new UpdateApplyPlan(
            1,
            target,
            source,
            stage,
            123,
            "1.0.0",
            "1.1.0",
            new string('f', 64));

        ReleaseUpdateException exception = Assert.ThrowsExactly<ReleaseUpdateException>(() =>
            UpdateProcessCommand.ApplyPackageOwnedFiles(plan));

        Assert.AreEqual("UPDATE_CURRENT_PACKAGE_INVALID", exception.Code);
        Assert.IsFalse(Directory.Exists(Path.Combine(stage, "backup")));
        Assert.AreEqual("old", File.ReadAllText(Path.Combine(target, "VibeTable.Next.exe")));
        Assert.AreEqual("1.0.0", InstalledPackageIdentity.Read(target).Version);
    }

    [TestMethod]
    public void CleanupValidationRequiresTargetToContainTheNewVersion()
    {
        string container = Root();
        string target = Path.Combine(container, "VibeTable.Next");
        CreatePackageTree(target, "1.1.0", "new");
        string stage = Path.Combine(container, ".VibeTable.Next.update-cleanup");
        string source = Path.Combine(stage, "package", "VibeTable");
        CreatePackageTree(source, "1.1.0", "new");
        var plan = new UpdateApplyPlan(
            1,
            target,
            source,
            stage,
            123,
            "1.0.0",
            "1.1.0",
            new string('c', 64));
        string planPath = Path.Combine(stage, "update-plan.json");
        File.WriteAllText(planPath, System.Text.Json.JsonSerializer.Serialize(plan));

        Assert.ThrowsExactly<ReleaseUpdateException>(() =>
            UpdateProcessCommand.ReadAndValidatePlan(planPath));
        UpdateApplyPlan validated = UpdateProcessCommand.ReadAndValidatePlan(
            planPath,
            targetAlreadyUpdated: true);

        Assert.AreEqual("1.1.0", validated.TargetVersion);
    }

    [TestMethod]
    [DoNotParallelize]
    public void PendingUpdateKeepsStageAndBackupUntilShellReadyConfirmation()
    {
        string container = Root();
        string target = Path.Combine(container, "VibeTable.Next");
        CreatePackageTree(target, "1.1.0", "new");
        string stage = Path.Combine(container, ".VibeTable.Next.update-pending");
        string source = Path.Combine(stage, "package", "VibeTable");
        CreatePackageTree(source, "1.1.0", "new");
        string backup = Path.Combine(stage, "backup");
        Directory.CreateDirectory(backup);
        string backupSentinel = Path.Combine(backup, "VibeTable.Next.exe");
        File.WriteAllText(backupSentinel, "old");
        string token = new('e', 64);
        var plan = new UpdateApplyPlan(
            1,
            target,
            source,
            stage,
            123,
            "1.0.0",
            "1.1.0",
            token,
            SmokeTest: true);
        File.WriteAllText(
            Path.Combine(stage, "update-plan.json"),
            System.Text.Json.JsonSerializer.Serialize(plan));
        PublishActivation(plan, int.MaxValue);
        string? previous = Environment.GetEnvironmentVariable(
            UpdateProcessCommand.SmokeTokenEnvironmentVariable);

        try
        {
            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                token);
            bool recognized = UpdateProcessCommand.TryCreateActivationGate(
                [
                    "--cleanup-update",
                    stage,
                    "--updater-pid",
                    int.MaxValue.ToString(System.Globalization.CultureInfo.InvariantCulture),
                    "--update-token",
                    token,
                    "--self-update-smoke",
                    "--test-mode",
                    "--readiness-dir",
                    Path.Combine(container, "readiness"),
                ],
                out IUpdateActivationGate? gate,
                runningRoot: target);

            Assert.IsTrue(recognized);
            Assert.IsNotNull(gate);
            Assert.IsTrue(Directory.Exists(stage));
            Assert.AreEqual("old", File.ReadAllText(backupSentinel));
            Assert.IsFalse(UpdateProcessCommand.TryCreateActivationGate(
                [
                    "--cleanup-update",
                    stage,
                    "--updater-pid",
                    int.MaxValue.ToString(System.Globalization.CultureInfo.InvariantCulture),
                    "--update-token",
                    token,
                    "--update-token",
                    token,
                    "--self-update-smoke",
                ],
                out _,
                runningRoot: target));
        }
        finally
        {
            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                previous);
        }
    }

    [TestMethod]
    [DoNotParallelize]
    public async Task ShellReadyConfirmationCleansStageAndWritesCompletionOnce()
    {
        string container = Root();
        string target = Path.Combine(container, "VibeTable.Next");
        CreatePackageTree(target, "1.1.0", "new");
        string stage = Path.Combine(container, ".VibeTable.Next.update-confirm");
        string source = Path.Combine(stage, "package", "VibeTable");
        CreatePackageTree(source, "1.1.0", "new");
        string backup = Path.Combine(stage, "backup");
        Directory.CreateDirectory(backup);
        File.WriteAllText(Path.Combine(backup, "VibeTable.Next.exe"), "old");
        string token = new('f', 64);
        var plan = new UpdateApplyPlan(
            1,
            target,
            source,
            stage,
            123,
            "1.0.0",
            "1.1.0",
            token,
            SmokeTest: true);
        File.WriteAllText(
            Path.Combine(stage, "update-plan.json"),
            System.Text.Json.JsonSerializer.Serialize(plan));
        PublishActivation(plan, int.MaxValue);
        string? previous = Environment.GetEnvironmentVariable(
            UpdateProcessCommand.SmokeTokenEnvironmentVariable);

        try
        {
            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                token);
            Assert.IsTrue(UpdateProcessCommand.TryCreateActivationGate(
                [
                    "--cleanup-update",
                    stage,
                    "--updater-pid",
                    int.MaxValue.ToString(System.Globalization.CultureInfo.InvariantCulture),
                    "--update-token",
                    token,
                    "--self-update-smoke",
                ],
                out IUpdateActivationGate? gate,
                runningRoot: target));
            Assert.IsNotNull(gate);

            gate.ConfirmActivation();
            gate.ConfirmActivation();
            Assert.IsTrue(
                await gate.Completion.WaitAsync(TimeSpan.FromSeconds(5)),
                ReadActivationFailure(stage));

            Assert.IsFalse(Directory.Exists(stage));
            using System.Text.Json.JsonDocument completion =
                System.Text.Json.JsonDocument.Parse(File.ReadAllText(Path.Combine(
                    target,
                    UpdateProcessCommand.SmokeCompletionFileName)));
            Assert.AreEqual(
                token,
                completion.RootElement.GetProperty("token").GetString());
            Assert.AreEqual(
                "1.1.0",
                completion.RootElement.GetProperty("targetVersion").GetString());
            Assert.AreEqual(
                Environment.ProcessId,
                completion.RootElement.GetProperty("processId").GetInt32());
            Assert.IsTrue(DateTimeOffset.TryParse(
                completion.RootElement.GetProperty("confirmedAt").GetString(),
                out _));
        }
        finally
        {
            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                previous);
        }
    }

    [TestMethod]
    [DoNotParallelize]
    public async Task FailedWorkspaceHealthProbeEndsSmokeWithoutConsumingPreparedActivation()
    {
        string container = Root();
        string target = Path.Combine(container, "VibeTable.Next");
        CreatePackageTree(target, "1.1.0", "new");
        string stage = Path.Combine(container, ".VibeTable.Next.update-health-failure");
        string source = Path.Combine(stage, "package", "VibeTable");
        CreatePackageTree(source, "1.1.0", "new");
        string token = new('d', 64);
        var plan = new UpdateApplyPlan(
            1,
            target,
            source,
            stage,
            123,
            "1.0.0",
            "1.1.0",
            token,
            SmokeTest: true);
        File.WriteAllText(
            Path.Combine(stage, "update-plan.json"),
            System.Text.Json.JsonSerializer.Serialize(plan));
        PublishActivation(plan, int.MaxValue);
        string? previous = Environment.GetEnvironmentVariable(
            UpdateProcessCommand.SmokeTokenEnvironmentVariable);

        try
        {
            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                token);
            Assert.IsTrue(UpdateProcessCommand.TryCreateActivationGate(
                [
                    "--cleanup-update",
                    stage,
                    "--updater-pid",
                    int.MaxValue.ToString(System.Globalization.CultureInfo.InvariantCulture),
                    "--update-token",
                    token,
                    "--self-update-smoke",
                ],
                out IUpdateActivationGate? gate,
                runningRoot: target));
            Assert.IsNotNull(gate);

            gate.FailActivation();

            Assert.IsFalse(await gate.Completion.WaitAsync(TimeSpan.FromSeconds(5)));
            Assert.IsTrue(Directory.Exists(stage));
            Assert.IsTrue(File.Exists(PendingUpdateActivationJournal.GetPointerPath(target)));
            Assert.IsFalse(File.Exists(Path.Combine(
                target,
                UpdateProcessCommand.SmokeCompletionFileName)));
        }
        finally
        {
            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                previous);
        }
    }

    [TestMethod]
    [DoNotParallelize]
    public async Task ShellReadyConfirmationRetainsBackupWhenTargetIdentityChanged()
    {
        string container = Root();
        string target = Path.Combine(container, "VibeTable.Next");
        CreatePackageTree(target, "1.1.0", "new");
        string stage = Path.Combine(container, ".VibeTable.Next.update-revalidate");
        string source = Path.Combine(stage, "package", "VibeTable");
        CreatePackageTree(source, "1.1.0", "new");
        string backup = Path.Combine(stage, "backup");
        Directory.CreateDirectory(backup);
        string backupSentinel = Path.Combine(backup, "VibeTable.Next.exe");
        File.WriteAllText(backupSentinel, "old");
        string token = new('a', 64);
        var plan = new UpdateApplyPlan(
            1,
            target,
            source,
            stage,
            123,
            "1.0.0",
            "1.1.0",
            token,
            SmokeTest: true);
        File.WriteAllText(
            Path.Combine(stage, "update-plan.json"),
            System.Text.Json.JsonSerializer.Serialize(plan));
        PublishActivation(plan, int.MaxValue);
        string? previous = Environment.GetEnvironmentVariable(
            UpdateProcessCommand.SmokeTokenEnvironmentVariable);

        try
        {
            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                token);
            Assert.IsTrue(UpdateProcessCommand.TryCreateActivationGate(
                [
                    "--cleanup-update",
                    stage,
                    "--updater-pid",
                    int.MaxValue.ToString(System.Globalization.CultureInfo.InvariantCulture),
                    "--update-token",
                    token,
                    "--self-update-smoke",
                ],
                out IUpdateActivationGate? gate,
                runningRoot: target));
            Assert.IsNotNull(gate);

            CreatePackageTree(target, "1.0.0", "changed");
            gate.ConfirmActivation();

            Assert.IsFalse(await gate.Completion.WaitAsync(TimeSpan.FromSeconds(5)));
            Assert.IsTrue(Directory.Exists(stage));
            Assert.AreEqual("old", File.ReadAllText(backupSentinel));
            Assert.IsFalse(File.Exists(Path.Combine(
                target,
                UpdateProcessCommand.SmokeCompletionFileName)));
        }
        finally
        {
            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                previous);
        }
    }

    [TestMethod]
    [DoNotParallelize]
    public async Task ShellReadyConfirmationIsNonBlockingAndSingleUse()
    {
        string container = Root();
        string target = Path.Combine(container, "VibeTable.Next");
        CreatePackageTree(target, "1.1.0", "new");
        string stage = Path.Combine(container, ".VibeTable.Next.update-async");
        string source = Path.Combine(stage, "package", "VibeTable");
        CreatePackageTree(source, "1.1.0", "new");
        string token = new('b', 64);
        var plan = new UpdateApplyPlan(
            1,
            target,
            source,
            stage,
            123,
            "1.0.0",
            "1.1.0",
            token,
            SmokeTest: true);
        File.WriteAllText(
            Path.Combine(stage, "update-plan.json"),
            System.Text.Json.JsonSerializer.Serialize(plan));
        PublishActivation(plan, int.MaxValue);
        string? previous = Environment.GetEnvironmentVariable(
            UpdateProcessCommand.SmokeTokenEnvironmentVariable);
        using var cleanupEntered = new ManualResetEventSlim();
        using var cleanupRelease = new ManualResetEventSlim();
        int cleanupCalls = 0;

        try
        {
            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                token);
            Assert.IsTrue(UpdateProcessCommand.TryCreateActivationGate(
                [
                    "--cleanup-update",
                    stage,
                    "--updater-pid",
                    int.MaxValue.ToString(System.Globalization.CultureInfo.InvariantCulture),
                    "--update-token",
                    token,
                    "--self-update-smoke",
                ],
                out IUpdateActivationGate? gate,
                runningRoot: target,
                waitForUpdaterExit: _ => Task.FromResult(true),
                cleanupStage: _ =>
                {
                    cleanupEntered.Set();
                    cleanupRelease.Wait(TimeSpan.FromSeconds(5));
                    Interlocked.Increment(ref cleanupCalls);
                    return true;
                }));
            Assert.IsNotNull(gate);

            Task confirmationCall = Task.Run(gate.ConfirmActivation);
            try
            {
                Assert.IsTrue(cleanupEntered.Wait(TimeSpan.FromSeconds(2)));
                await confirmationCall.WaitAsync(TimeSpan.FromSeconds(1));
                gate.ConfirmActivation();
                Assert.IsFalse(gate.Completion.IsCompleted);
                Assert.AreEqual(0, Volatile.Read(ref cleanupCalls));
            }
            finally
            {
                cleanupRelease.Set();
            }
            Assert.IsTrue(await gate.Completion.WaitAsync(TimeSpan.FromSeconds(5)));
            Assert.AreEqual(1, Volatile.Read(ref cleanupCalls));
        }
        finally
        {
            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                previous);
        }
    }

    [TestMethod]
    [DoNotParallelize]
    public async Task FailedCleanupRetainsStageAndAllowsANewGateToRetry()
    {
        string container = Root();
        string target = Path.Combine(container, "VibeTable.Next");
        CreatePackageTree(target, "1.1.0", "new");
        string stage = Path.Combine(container, ".VibeTable.Next.update-retry");
        string source = Path.Combine(stage, "package", "VibeTable");
        CreatePackageTree(source, "1.1.0", "new");
        string backup = Path.Combine(stage, "backup");
        Directory.CreateDirectory(backup);
        File.WriteAllText(Path.Combine(backup, "VibeTable.Next.exe"), "old");
        string token = new('c', 64);
        var plan = new UpdateApplyPlan(
            1, target, source, stage, 123, "1.0.0", "1.1.0", token, SmokeTest: true);
        File.WriteAllText(
            Path.Combine(stage, "update-plan.json"),
            System.Text.Json.JsonSerializer.Serialize(plan));
        PublishActivation(plan, int.MaxValue);
        string? previous = Environment.GetEnvironmentVariable(
            UpdateProcessCommand.SmokeTokenEnvironmentVariable);
        string[] arguments =
        [
            "--cleanup-update",
            stage,
            "--updater-pid",
            int.MaxValue.ToString(System.Globalization.CultureInfo.InvariantCulture),
            "--update-token",
            token,
            "--self-update-smoke",
        ];

        try
        {
            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                token);
            Assert.IsTrue(UpdateProcessCommand.TryCreateActivationGate(
                arguments,
                out IUpdateActivationGate? first,
                runningRoot: target,
                waitForUpdaterExit: _ => Task.FromResult(true),
                cleanupStage: _ => false));
            Assert.IsNotNull(first);
            first.ConfirmActivation();
            Assert.IsFalse(await first.Completion.WaitAsync(TimeSpan.FromSeconds(5)));
            Assert.IsTrue(Directory.Exists(stage));

            Assert.IsTrue(UpdateProcessCommand.TryCreateActivationGate(
                arguments,
                out IUpdateActivationGate? retry,
                runningRoot: target));
            Assert.IsNotNull(retry);
            retry.ConfirmActivation();
            Assert.IsTrue(await retry.Completion.WaitAsync(TimeSpan.FromSeconds(5)));
            Assert.IsFalse(Directory.Exists(stage));
        }
        finally
        {
            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                previous);
        }
    }

    [TestMethod]
    [DoNotParallelize]
    public async Task UpdaterWaitFailureRetainsStageAndBackup()
    {
        string container = Root();
        string target = Path.Combine(container, "VibeTable.Next");
        CreatePackageTree(target, "1.1.0", "new");
        string stage = Path.Combine(container, ".VibeTable.Next.update-wait-failure");
        string source = Path.Combine(stage, "package", "VibeTable");
        CreatePackageTree(source, "1.1.0", "new");
        string backup = Path.Combine(stage, "backup");
        Directory.CreateDirectory(backup);
        string backupSentinel = Path.Combine(backup, "VibeTable.Next.exe");
        File.WriteAllText(backupSentinel, "old");
        string token = new('d', 64);
        var plan = new UpdateApplyPlan(
            1, target, source, stage, 123, "1.0.0", "1.1.0", token, SmokeTest: true);
        File.WriteAllText(
            Path.Combine(stage, "update-plan.json"),
            System.Text.Json.JsonSerializer.Serialize(plan));
        PublishActivation(plan, int.MaxValue);
        string? previous = Environment.GetEnvironmentVariable(
            UpdateProcessCommand.SmokeTokenEnvironmentVariable);

        try
        {
            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                token);
            Assert.IsTrue(UpdateProcessCommand.TryCreateActivationGate(
                [
                    "--cleanup-update", stage,
                    "--updater-pid", int.MaxValue.ToString(),
                    "--update-token", token,
                    "--self-update-smoke",
                ],
                out IUpdateActivationGate? gate,
                runningRoot: target,
                waitForUpdaterExit: _ => Task.FromResult(false)));
            Assert.IsNotNull(gate);
            gate.ConfirmActivation();

            Assert.IsFalse(await gate.Completion.WaitAsync(TimeSpan.FromSeconds(5)));
            Assert.IsTrue(Directory.Exists(stage));
            Assert.AreEqual("old", File.ReadAllText(backupSentinel));
            Assert.IsFalse(File.Exists(Path.Combine(
                target,
                UpdateProcessCommand.SmokeCompletionFileName)));
        }
        finally
        {
            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                previous);
        }
    }

    [TestMethod]
    [DoNotParallelize]
    public async Task ConcurrentActivationGatesAllowOnlyOneCleanupWinner()
    {
        string container = Root();
        string target = Path.Combine(container, "VibeTable.Next");
        CreatePackageTree(target, "1.1.0", "new");
        string stage = Path.Combine(container, ".VibeTable.Next.update-race");
        string source = Path.Combine(stage, "package", "VibeTable");
        CreatePackageTree(source, "1.1.0", "new");
        Directory.CreateDirectory(Path.Combine(stage, "backup"));
        string token = new('9', 64);
        var plan = new UpdateApplyPlan(
            1, target, source, stage, 123, "1.0.0", "1.1.0", token, SmokeTest: true);
        File.WriteAllText(
            Path.Combine(stage, "update-plan.json"),
            System.Text.Json.JsonSerializer.Serialize(plan));
        PublishActivation(plan, int.MaxValue);
        string? previous = Environment.GetEnvironmentVariable(
            UpdateProcessCommand.SmokeTokenEnvironmentVariable);
        string[] arguments =
        [
            "--cleanup-update", stage,
            "--updater-pid", int.MaxValue.ToString(),
            "--update-token", token,
            "--self-update-smoke",
        ];

        try
        {
            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                token);
            Assert.IsTrue(UpdateProcessCommand.TryCreateActivationGate(
                arguments, out IUpdateActivationGate? first, runningRoot: target));
            Assert.IsTrue(UpdateProcessCommand.TryCreateActivationGate(
                arguments, out IUpdateActivationGate? second, runningRoot: target));
            Assert.IsNotNull(first);
            Assert.IsNotNull(second);

            await Task.WhenAll(
                Task.Run(first.ConfirmActivation),
                Task.Run(second.ConfirmActivation));
            bool[] results = await Task.WhenAll(
                first.Completion.WaitAsync(TimeSpan.FromSeconds(5)),
                second.Completion.WaitAsync(TimeSpan.FromSeconds(5)));

            Assert.AreEqual(1, results.Count(result => result));
            Assert.IsFalse(
                Directory.Exists(stage),
                Directory.Exists(stage)
                    ? string.Join(", ", Directory.EnumerateFileSystemEntries(
                        stage, "*", SearchOption.AllDirectories))
                    : "stage absent");
            Assert.IsTrue(File.Exists(Path.Combine(
                target,
                UpdateProcessCommand.SmokeCompletionFileName)));
        }
        finally
        {
            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                previous);
        }
    }

    [TestMethod]
    [DoNotParallelize]
    public void SmokePlanRequiresTheMatchingProcessEnvironmentToken()
    {
        string target = CreateInstalledPackage("1.0.0");
        string stage = Path.Combine(Path.GetDirectoryName(target)!, ".VibeTable.Next.update-smoke");
        string source = Path.Combine(stage, "package", "VibeTable");
        CreatePackageTree(source, "1.1.0", "new");
        string token = new('d', 64);
        var plan = new UpdateApplyPlan(
            1,
            target,
            source,
            stage,
            123,
            "1.0.0",
            "1.1.0",
            token,
            SmokeTest: true);
        string planPath = Path.Combine(stage, "update-plan.json");
        File.WriteAllText(planPath, System.Text.Json.JsonSerializer.Serialize(plan));
        string? previous = Environment.GetEnvironmentVariable(
            UpdateProcessCommand.SmokeTokenEnvironmentVariable);

        try
        {
            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                null);
            ReleaseUpdateException rejected = Assert.ThrowsExactly<ReleaseUpdateException>(() =>
                UpdateProcessCommand.ReadAndValidatePlan(planPath));
            Assert.AreEqual("UPDATE_PLAN_INVALID", rejected.Code);

            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                token);
            UpdateApplyPlan validated = UpdateProcessCommand.ReadAndValidatePlan(planPath);
            Assert.IsTrue(validated.SmokeTest);
        }
        finally
        {
            Environment.SetEnvironmentVariable(
                UpdateProcessCommand.SmokeTokenEnvironmentVariable,
                previous);
        }
    }

    [TestMethod]
    public void ExtractRejectsZipSlipWithoutWritingOutsideDestination()
    {
        string root = Root();
        string archivePath = Path.Combine(root, "unsafe.zip");
        using (ZipArchive archive = ZipFile.Open(archivePath, ZipArchiveMode.Create))
        {
            ZipArchiveEntry entry = archive.CreateEntry("VibeTable/../outside.txt");
            using StreamWriter writer = new(entry.Open());
            writer.Write("unsafe");
        }
        string destination = Path.Combine(root, "extract");

        ReleaseUpdateException exception = Assert.ThrowsExactly<ReleaseUpdateException>(() =>
            ReleasePackageStager.ExtractVerifiedPackage(archivePath, destination, "1.1.0"));

        Assert.AreEqual("UPDATE_ARCHIVE_UNSAFE", exception.Code);
        Assert.IsFalse(File.Exists(Path.Combine(root, "outside.txt")));
    }

    [TestMethod]
    public void ExtractRejectsWindowsAlternateDataStreamNames()
    {
        string root = Root();
        string archivePath = Path.Combine(root, "ads.zip");
        using (ZipArchive archive = ZipFile.Open(archivePath, ZipArchiveMode.Create))
        {
            WriteEntry(archive, "VibeTable/resources/config.json:payload", "unsafe");
        }

        ReleaseUpdateException exception = Assert.ThrowsExactly<ReleaseUpdateException>(() =>
            ReleasePackageStager.ExtractVerifiedPackage(
                archivePath,
                Path.Combine(root, "ads-extract"),
                "1.1.0"));

        Assert.AreEqual("UPDATE_ARCHIVE_UNSAFE", exception.Code);
    }

    [TestMethod]
    public void BuildDownloadRoutesEnforcesAutoOrderingExplicitMirrorsDirectAndCustomIsolation()
    {
        var package = new Uri("https://github.com/FelixJI/VibeTable/releases/download/v1.1.0/VibeTable-v1.1.0-win-x64.zip");
        var checksum = new Uri("https://github.com/FelixJI/VibeTable/releases/download/v1.1.0/VibeTable-v1.1.0-win-x64.zip.sha256");

        IReadOnlyList<ReleaseDownloadRoute> autoRoutes = UpdateDownloadProxy.BuildDownloadRoutes(
            package, checksum, AppSettingsUpdateProxyOption.Auto, null);
        CollectionAssert.AreEqual(
            new[]
            {
                AppSettingsUpdateProxyOption.GhProxyCom,
                AppSettingsUpdateProxyOption.GhFastTop,
                AppSettingsUpdateProxyOption.Direct,
            },
            autoRoutes.Select(route => route.SourceId).ToArray());
        Assert.StartsWith("https://gh-proxy.com/https://github.com/", autoRoutes[0].DownloadUri.AbsoluteUri);
        Assert.StartsWith("https://ghfast.top/https://github.com/", autoRoutes[1].DownloadUri.AbsoluteUri);
        Assert.AreEqual(package, autoRoutes[2].DownloadUri);

        IReadOnlyList<ReleaseDownloadRoute> directRoutes = UpdateDownloadProxy.BuildDownloadRoutes(
            package, checksum, AppSettingsUpdateProxyOption.Direct, null);
        CollectionAssert.AreEqual(
            new[] { AppSettingsUpdateProxyOption.Direct },
            directRoutes.Select(route => route.SourceId).ToArray());

        IReadOnlyList<ReleaseDownloadRoute> customRoutes = UpdateDownloadProxy.BuildDownloadRoutes(
            package, checksum, AppSettingsUpdateProxyOption.Custom, "https://mirror.example/prefix");
        CollectionAssert.AreEqual(
            new[] { AppSettingsUpdateProxyOption.Custom },
            customRoutes.Select(route => route.SourceId).ToArray());
        Assert.StartsWith("https://mirror.example/prefix/https://github.com/", customRoutes[0].DownloadUri.AbsoluteUri);

        foreach (string mirror in new[]
        {
            AppSettingsUpdateProxyOption.GhProxyCom,
            AppSettingsUpdateProxyOption.GhFastTop,
            AppSettingsUpdateProxyOption.GhproxyNet,
        })
        {
            IReadOnlyList<ReleaseDownloadRoute> routes = UpdateDownloadProxy.BuildDownloadRoutes(
                package, checksum, mirror, null);
            CollectionAssert.AreEqual(
                new[] { mirror, AppSettingsUpdateProxyOption.Direct },
                routes.Select(route => route.SourceId).ToArray());
        }
    }

    [TestMethod]
    public async Task ClientCheckFallsBackDirectlyToLatestReleaseAndRetriesOnceOnTransientFaults()
    {
        byte[] package = Encoding.UTF8.GetBytes("package");
        string digest = Convert.ToHexString(SHA256.HashData(package)).ToLowerInvariant();
        string latestJson = $$"""
            {"tag_name":"v1.2.0","name":"Latest","body":"notes","html_url":"https://github.com/FelixJI/VibeTable/releases/tag/v1.2.0","draft":false,"prerelease":false,"published_at":"2026-10-01T00:00:00Z","assets":[{"name":"VibeTable-v1.2.0-win-x64.zip","state":"uploaded","size":{{package.Length}},"digest":"sha256:{{digest}}","browser_download_url":"https://github.com/FelixJI/VibeTable/releases/download/v1.2.0/VibeTable-v1.2.0-win-x64.zip"},{"name":"VibeTable-v1.2.0-win-x64.zip.sha256","state":"uploaded","size":100,"digest":null,"browser_download_url":"https://github.com/FelixJI/VibeTable/releases/download/v1.2.0/VibeTable-v1.2.0-win-x64.zip.sha256"}]}
            """;
        var clock = new ManualTimeProvider();
        var seen = new List<Uri>();
        int latestCalls = 0;
        var firstLatestFailed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var http = new HttpClient(new AsyncDelegateHandler((request, _) =>
        {
            seen.Add(request.RequestUri!);
            if (request.RequestUri == GitHubReleaseUpdateClient.ReleasesUri)
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.ServiceUnavailable));
            }
            Assert.AreEqual(GitHubReleaseUpdateClient.LatestReleaseUri, request.RequestUri);
            latestCalls++;
            if (latestCalls == 1)
            {
                firstLatestFailed.TrySetResult();
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.BadGateway));
            }
            return Task.FromResult(JsonResponse(latestJson));
        }));
        var client = new GitHubReleaseUpdateClient(http, clock);

        Task<ReleaseUpdateCandidate?> checkTask = client.CheckAsync(
            "1.0.0",
            AppSettingsUpdateProxyOption.Auto,
            null,
            CancellationToken.None);
        await firstLatestFailed.Task.WaitAsync(TimeSpan.FromSeconds(5));
        // Advance past transient retry delay (spin briefly if timer registration is racing).
        for (int i = 0; i < 20 && !checkTask.IsCompleted; i++)
        {
            clock.Advance(GitHubReleaseUpdateClient.DefaultTransientRetryDelay);
            await Task.Yield();
        }
        ReleaseUpdateCandidate? candidate = await checkTask.WaitAsync(TimeSpan.FromSeconds(5));

        Assert.IsNotNull(candidate);
        Assert.AreEqual("1.2.0", candidate.Version.ToString());
        Assert.IsTrue(candidate.NotesTruncated);
        Assert.IsTrue(seen.All(uri => uri.Host.Equals("api.github.com", StringComparison.OrdinalIgnoreCase)));
        CollectionAssert.AreEqual(
            new[]
            {
                GitHubReleaseUpdateClient.ReleasesUri,
                GitHubReleaseUpdateClient.LatestReleaseUri,
                GitHubReleaseUpdateClient.LatestReleaseUri,
            },
            seen);
        CollectionAssert.AreEqual(
            new[]
            {
                AppSettingsUpdateProxyOption.GhProxyCom,
                AppSettingsUpdateProxyOption.GhFastTop,
                AppSettingsUpdateProxyOption.Direct,
            },
            candidate.GetEffectiveDownloadRoutes().Select(route => route.SourceId).ToArray());
    }

    [TestMethod]
    public async Task ClientCheckFailsFastOnNonTransientStatusAndStopsImmediatelyOnCancel()
    {
        var seen = new List<Uri>();
        using var forbiddenHttp = new HttpClient(new DelegateHandler((request, _) =>
        {
            seen.Add(request.RequestUri!);
            return new HttpResponseMessage(HttpStatusCode.Forbidden);
        }));
        var forbiddenClient = new GitHubReleaseUpdateClient(forbiddenHttp);

        ReleaseUpdateException forbidden = await Assert.ThrowsExactlyAsync<ReleaseUpdateException>(
            () => forbiddenClient.CheckAsync("1.0.0", AppSettingsUpdateProxyOption.Auto, null, CancellationToken.None));
        Assert.AreEqual("UPDATE_CHECK_HTTP_FAILED", forbidden.Code);
        Assert.HasCount(1, seen);

        var cancelRequests = new List<Uri>();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var cancelHttp = new HttpClient(new AsyncDelegateHandler(async (request, token) =>
        {
            cancelRequests.Add(request.RequestUri!);
            started.TrySetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, token);
            return new HttpResponseMessage(HttpStatusCode.OK);
        }));
        var cancelClient = new GitHubReleaseUpdateClient(cancelHttp);
        using var cts = new CancellationTokenSource();
        Task<ReleaseUpdateCandidate?> task = cancelClient.CheckAsync(
            "1.0.0", AppSettingsUpdateProxyOption.Auto, null, cts.Token);
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        cts.Cancel();

        await Assert.ThrowsAsync<OperationCanceledException>(() => task.WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.HasCount(1, cancelRequests);
    }

    [TestMethod]
    public async Task ClientCheckBoundedHeaderTimeoutFallsBackToLatestReleaseDirectly()
    {
        byte[] package = Encoding.UTF8.GetBytes("package");
        string digest = Convert.ToHexString(SHA256.HashData(package)).ToLowerInvariant();
        string latestJson = $$"""
            {"tag_name":"v1.1.0","name":"Update","body":"ok","html_url":"https://github.com/FelixJI/VibeTable/releases/tag/v1.1.0","draft":false,"prerelease":false,"published_at":"2026-10-01T00:00:00Z","assets":[{"name":"VibeTable-v1.1.0-win-x64.zip","state":"uploaded","size":{{package.Length}},"digest":"sha256:{{digest}}","browser_download_url":"https://github.com/FelixJI/VibeTable/releases/download/v1.1.0/VibeTable-v1.1.0-win-x64.zip"},{"name":"VibeTable-v1.1.0-win-x64.zip.sha256","state":"uploaded","size":100,"digest":null,"browser_download_url":"https://github.com/FelixJI/VibeTable/releases/download/v1.1.0/VibeTable-v1.1.0-win-x64.zip.sha256"}]}
            """;
        var clock = new ManualTimeProvider();
        var listStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var http = new HttpClient(new AsyncDelegateHandler(async (request, token) =>
        {
            if (request.RequestUri == GitHubReleaseUpdateClient.ReleasesUri)
            {
                listStarted.TrySetResult();
                await Task.Delay(Timeout.InfiniteTimeSpan, token);
            }
            Assert.AreEqual(GitHubReleaseUpdateClient.LatestReleaseUri, request.RequestUri);
            return JsonResponse(latestJson);
        }));
        var client = new GitHubReleaseUpdateClient(http, clock);

        Task<ReleaseUpdateCandidate?> task = client.CheckAsync(
            "1.0.0", AppSettingsUpdateProxyOption.Auto, null, CancellationToken.None);
        await listStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        clock.Advance(GitHubReleaseUpdateClient.DefaultAttemptHeaderTimeout);

        ReleaseUpdateCandidate? candidate = await task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.IsNotNull(candidate);
        Assert.AreEqual("1.1.0", candidate.Version.ToString());
    }

    [TestMethod]
    public async Task StagerAllowsSlowContinuousDownloadPastThirtyMinutesWithoutTotalDeadlineTimeout()
    {
        byte[] archive = CreatePackageArchive("1.1.0");
        string digest = Convert.ToHexString(SHA256.HashData(archive)).ToLowerInvariant();
        string installRoot = CreateInstalledPackage("1.0.0");
        var clock = new ManualTimeProvider();
        // Each chunk waits 20s (< 30s read-idle timeout) across >100 chunks (~40+ simulated minutes).
        int chunkSize = Math.Max(1, archive.Length / 110);
        using var http = new HttpClient(new DelegateHandler((request, _) =>
            new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = request.RequestUri!.AbsoluteUri.EndsWith(".sha256", StringComparison.Ordinal)
                    ? new StringContent($"{digest}  VibeTable-v1.1.0-win-x64.zip\n", Encoding.UTF8)
                    : new StreamContent(new SlowTrickleStream(archive, chunkSize, clock, TimeSpan.FromSeconds(20))),
            }));
        var stager = new ReleasePackageStager(http, clock);
        var candidate = new ReleaseUpdateCandidate(
            new StableReleaseVersion(1, 1, 0),
            "VibeTable-v1.1.0-win-x64.zip",
            new Uri("https://github.com/update.zip"),
            new Uri("https://github.com/update.zip.sha256"),
            digest,
            archive.Length,
            "https://github.com/release",
            [],
            false);

        string planPath = await stager.StageAsync(candidate, installRoot, "1.0.0", 123, CancellationToken.None);
        Assert.AreEqual("1.1.0", UpdateProcessCommand.ReadAndValidatePlan(planPath).TargetVersion);
    }

    [TestMethod]
    public async Task StagerAutoModeFallsBackAcrossMirrorsToDirectCleaningPartialsAndPreservingProgress()
    {
        byte[] archive = CreatePackageArchive("1.1.0");
        string digest = Convert.ToHexString(SHA256.HashData(archive)).ToLowerInvariant();
        string installRoot = CreateInstalledPackage("1.0.0");
        var directPackage = new Uri("https://github.com/FelixJI/VibeTable/releases/download/v1.1.0/VibeTable-v1.1.0-win-x64.zip");
        var directChecksum = new Uri("https://github.com/FelixJI/VibeTable/releases/download/v1.1.0/VibeTable-v1.1.0-win-x64.zip.sha256");
        IReadOnlyList<ReleaseDownloadRoute> routes = UpdateDownloadProxy.BuildDownloadRoutes(
            directPackage, directChecksum, AppSettingsUpdateProxyOption.Auto, null);
        var candidate = new ReleaseUpdateCandidate(
            new StableReleaseVersion(1, 1, 0),
            "VibeTable-v1.1.0-win-x64.zip",
            routes[0].DownloadUri,
            routes[0].ChecksumUri,
            digest,
            archive.Length,
            "https://github.com/release",
            [],
            false,
            routes);

        var requestedHosts = new List<string>();
        using var http = new HttpClient(new DelegateHandler((request, _) =>
        {
            string host = request.RequestUri!.Host;
            bool isChecksum = request.RequestUri!.AbsoluteUri.EndsWith(".sha256", StringComparison.Ordinal);
            if (!isChecksum) requestedHosts.Add(host);
            if (isChecksum)
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent($"{digest}  {candidate.AssetName}\n", Encoding.UTF8),
                };
            }
            if (host == "gh-proxy.com")
            {
                // Mid-transfer disconnect after partial bytes written to package.zip.
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StreamContent(new FailingMidwayStream(archive, archive.Length / 2)),
                };
            }
            if (host == "ghfast.top")
            {
                // HTML error page disguised as HTTP 200.
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("<html>rate limited</html>", Encoding.UTF8, "text/html"),
                };
            }
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StreamContent(new ChunkedArchiveStream(archive)),
            };
        }));

        var progress = new List<long>();
        var stager = new ReleasePackageStager(http);
        string planPath = await stager.StageAsync(
            candidate,
            installRoot,
            "1.0.0",
            123,
            CancellationToken.None,
            (bytes, size) =>
            {
                Assert.AreEqual(archive.LongLength, size);
                progress.Add(bytes);
            });

        CollectionAssert.AreEqual(new[] { "gh-proxy.com", "ghfast.top", "github.com" }, requestedHosts);
        Assert.AreEqual(0L, progress[0]);
        Assert.AreEqual(archive.LongLength, progress[^1]);
        Assert.AreEqual("1.1.0", UpdateProcessCommand.ReadAndValidatePlan(planPath).TargetVersion);
        Assert.HasCount(1, Directory.GetDirectories(Root(), ".VibeTable.Next.update-*"));
    }

    [TestMethod]
    public async Task StagerHeaderTimeoutOnFirstMirrorSwitchesToNextRoute()
    {
        byte[] archive = CreatePackageArchive("1.1.0");
        string digest = Convert.ToHexString(SHA256.HashData(archive)).ToLowerInvariant();
        string installRoot = CreateInstalledPackage("1.0.0");
        var directPackage = new Uri("https://github.com/FelixJI/VibeTable/releases/download/v1.1.0/VibeTable-v1.1.0-win-x64.zip");
        var directChecksum = new Uri("https://github.com/FelixJI/VibeTable/releases/download/v1.1.0/VibeTable-v1.1.0-win-x64.zip.sha256");
        IReadOnlyList<ReleaseDownloadRoute> routes = UpdateDownloadProxy.BuildDownloadRoutes(
            directPackage, directChecksum, AppSettingsUpdateProxyOption.Auto, null);
        var candidate = new ReleaseUpdateCandidate(
            new StableReleaseVersion(1, 1, 0),
            "VibeTable-v1.1.0-win-x64.zip",
            routes[0].DownloadUri,
            routes[0].ChecksumUri,
            digest,
            archive.Length,
            "https://github.com/release",
            [],
            false,
            routes);

        var clock = new ManualTimeProvider();
        var stalled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var seenHosts = new List<string>();
        using var http = new HttpClient(new AsyncDelegateHandler(async (request, token) =>
        {
            string host = request.RequestUri!.Host;
            seenHosts.Add(host);
            if (host == "gh-proxy.com")
            {
                stalled.TrySetResult();
                await Task.Delay(Timeout.InfiniteTimeSpan, token);
            }
            bool isChecksum = request.RequestUri!.AbsoluteUri.EndsWith(".sha256", StringComparison.Ordinal);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = isChecksum
                    ? new StringContent($"{digest}  {candidate.AssetName}\n", Encoding.UTF8)
                    : new ByteArrayContent(archive),
            };
        }));

        var stager = new ReleasePackageStager(http, clock);
        Task<string> staging = stager.StageAsync(candidate, installRoot, "1.0.0", 123, CancellationToken.None);
        await stalled.Task.WaitAsync(TimeSpan.FromSeconds(5));
        clock.Advance(ReleasePackageStager.DefaultChecksumHeadersTimeout);

        string planPath = await staging.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.AreEqual("1.1.0", UpdateProcessCommand.ReadAndValidatePlan(planPath).TargetVersion);
        CollectionAssert.AreEqual(new[] { "gh-proxy.com", "ghfast.top", "ghfast.top" }, seenHosts);
    }

    [TestMethod]
    [DataRow(AppSettingsUpdateProxyOption.Direct, null)]
    [DataRow(AppSettingsUpdateProxyOption.Custom, "https://custom.mirror.example/")]
    public async Task StagerRespectsDirectAndCustomIsolationWithoutFallingBack(string proxy, string? customUrl)
    {
        byte[] archive = CreatePackageArchive("1.1.0");
        string digest = Convert.ToHexString(SHA256.HashData(archive)).ToLowerInvariant();
        string installRoot = CreateInstalledPackage("1.0.0");
        var directPackage = new Uri("https://github.com/FelixJI/VibeTable/releases/download/v1.1.0/VibeTable-v1.1.0-win-x64.zip");
        var directChecksum = new Uri("https://github.com/FelixJI/VibeTable/releases/download/v1.1.0/VibeTable-v1.1.0-win-x64.zip.sha256");
        IReadOnlyList<ReleaseDownloadRoute> routes = UpdateDownloadProxy.BuildDownloadRoutes(
            directPackage, directChecksum, proxy, customUrl);
        var candidate = new ReleaseUpdateCandidate(
            new StableReleaseVersion(1, 1, 0),
            "VibeTable-v1.1.0-win-x64.zip",
            routes[0].DownloadUri,
            routes[0].ChecksumUri,
            digest,
            archive.Length,
            "https://github.com/release",
            [],
            false,
            routes);

        var requested = new List<Uri>();
        using var http = new HttpClient(new DelegateHandler((request, _) =>
        {
            requested.Add(request.RequestUri!);
            return new HttpResponseMessage(HttpStatusCode.BadGateway);
        }));
        var stager = new ReleasePackageStager(http);

        ReleaseUpdateException failure = await Assert.ThrowsExactlyAsync<ReleaseUpdateException>(
            () => stager.StageAsync(candidate, installRoot, "1.0.0", 123, CancellationToken.None));
        Assert.AreEqual("UPDATE_CHECKSUM_DOWNLOAD_FAILED", failure.Code);
        Assert.HasCount(1, requested);
        Assert.AreEqual(routes[0].ChecksumUri, requested[0]);
        Assert.IsEmpty(Directory.GetDirectories(Root(), ".VibeTable.Next.update-*"));
    }

    [TestMethod]
    public async Task StagerStopsImmediatelyOnCancellationWithoutSwitchingRouteAndCleansPartials()
    {
        byte[] archive = CreatePackageArchive("1.1.0");
        string digest = Convert.ToHexString(SHA256.HashData(archive)).ToLowerInvariant();
        string installRoot = CreateInstalledPackage("1.0.0");
        var directPackage = new Uri("https://github.com/FelixJI/VibeTable/releases/download/v1.1.0/VibeTable-v1.1.0-win-x64.zip");
        var directChecksum = new Uri("https://github.com/FelixJI/VibeTable/releases/download/v1.1.0/VibeTable-v1.1.0-win-x64.zip.sha256");
        IReadOnlyList<ReleaseDownloadRoute> routes = UpdateDownloadProxy.BuildDownloadRoutes(
            directPackage, directChecksum, AppSettingsUpdateProxyOption.Auto, null);
        var candidate = new ReleaseUpdateCandidate(
            new StableReleaseVersion(1, 1, 0),
            "VibeTable-v1.1.0-win-x64.zip",
            routes[0].DownloadUri,
            routes[0].ChecksumUri,
            digest,
            archive.Length,
            "https://github.com/release",
            [],
            false,
            routes);

        var paused = new PausingAfterFirstChunkStream(archive);
        var hosts = new List<string>();
        using var http = new HttpClient(new DelegateHandler((request, _) =>
        {
            hosts.Add(request.RequestUri!.Host);
            bool isChecksum = request.RequestUri!.AbsoluteUri.EndsWith(".sha256", StringComparison.Ordinal);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = isChecksum
                    ? new StringContent($"{digest}  {candidate.AssetName}\n", Encoding.UTF8)
                    : new StreamContent(paused),
            };
        }));

        using var cts = new CancellationTokenSource();
        var stager = new ReleasePackageStager(http);
        Task<string> staging = stager.StageAsync(candidate, installRoot, "1.0.0", 123, cts.Token);
        await paused.FirstChunkDelivered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        cts.Cancel();

        await Assert.ThrowsAsync<OperationCanceledException>(() => staging.WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.IsTrue(hosts.All(host => host == "gh-proxy.com"), $"Unexpected fallback hosts: {string.Join(", ", hosts)}");
        Assert.IsEmpty(Directory.GetDirectories(Root(), ".VibeTable.Next.update-*"));
    }

    private sealed class SlowTrickleStream(
        byte[] data,
        int chunkSize,
        ManualTimeProvider clock,
        TimeSpan stepDelay) : MemoryStream(data)
    {
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            clock.Advance(stepDelay);
            int limit = Math.Min(buffer.Length, chunkSize);
            return base.ReadAsync(buffer[..limit], cancellationToken);
        }
    }

    private sealed class FailingMidwayStream(byte[] data, int failAfterBytes) : MemoryStream(data)
    {
        private int _delivered;

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (_delivered >= failAfterBytes)
            {
                throw new IOException("simulated stream reset");
            }
            int limit = Math.Min(buffer.Length, failAfterBytes - _delivered);
            ValueTask<int> result = base.ReadAsync(buffer[..limit], cancellationToken);
            _delivered += result.Result;
            return result;
        }
    }

    private sealed class PausingAfterFirstChunkStream(byte[] data) : MemoryStream(data)
    {
        private bool _firstReturned;
        public TaskCompletionSource FirstChunkDelivered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (!_firstReturned)
            {
                _firstReturned = true;
                int count = await base.ReadAsync(buffer[..Math.Min(buffer.Length, 32)], cancellationToken);
                FirstChunkDelivered.TrySetResult();
                return count;
            }
            await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
            return 0;
        }
    }

    private sealed class AsyncDelegateHandler(
        Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> handler)
        : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken) =>
            handler(request, cancellationToken);
    }

    private sealed class ChunkedArchiveStream(byte[] archive) : MemoryStream(archive)
    {
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken token = default)
            => base.ReadAsync(buffer[..Math.Min(buffer.Length, 80)], token);
    }

    private string CreateInstalledPackage(string version)
    {
        string root = Path.Combine(Root(), "VibeTable.Next");
        CreatePackageTree(root, version, "old");
        File.WriteAllText(Path.Combine(root, "user-data.db"), "user");
        return root;
    }

    private static void CreatePackageTree(string root, string version, string executableContent)
    {
        Directory.CreateDirectory(Path.Combine(root, "resources"));
        File.WriteAllText(Path.Combine(root, "VibeTable.Next.exe"), executableContent);
        File.WriteAllText(Path.Combine(root, "release.json"), ReleaseJson(version));
        File.WriteAllText(Path.Combine(root, "resources", "publish-layout.json"), "{}");
    }

    private static byte[] CreatePackageArchive(string version)
    {
        using var buffer = new MemoryStream();
        using (var archive = new ZipArchive(buffer, ZipArchiveMode.Create, leaveOpen: true))
        {
            WriteEntry(archive, "VibeTable/VibeTable.Next.exe", "new");
            WriteEntry(archive, "VibeTable/release.json", ReleaseJson(version));
            WriteEntry(archive, "VibeTable/resources/publish-layout.json", "{}");
        }
        return buffer.ToArray();
    }

    private static void WriteEntry(ZipArchive archive, string name, string content)
    {
        ZipArchiveEntry entry = archive.CreateEntry(name);
        using StreamWriter writer = new(entry.Open(), Encoding.UTF8);
        writer.Write(content);
    }

    private static string ReleaseJson(string version) =>
        $$"""{"product":"VibeTable","version":"{{version}}","platform":"windows","architecture":"x64"}""";

    private static void PublishActivation(UpdateApplyPlan plan, int updaterProcessId) =>
        PendingUpdateActivationJournal.Publish(
            plan,
            new UpdateProcessIdentity(
                updaterProcessId,
                new DateTimeOffset(2026, 8, 27, 4, 0, 0, TimeSpan.Zero)));

    private static string ReadActivationFailure(string stageRoot)
    {
        string path = stageRoot.TrimEnd(
            Path.DirectorySeparatorChar,
            Path.AltDirectorySeparatorChar) + ".activation-error.txt";
        return File.Exists(path)
            ? File.ReadAllText(path)
            : "No activation failure evidence was written.";
    }

    private string Root()
    {
        _root ??= Path.Combine(
            Environment.CurrentDirectory,
            "build",
            "desktop-update-tests",
            Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_root);
        return _root;
    }

    private static HttpResponseMessage JsonResponse(string json) => new(HttpStatusCode.OK)
    {
        Content = new StringContent(json, Encoding.UTF8, "application/json"),
    };

    private sealed class DelegateHandler(
        Func<HttpRequestMessage, CancellationToken, HttpResponseMessage> handler)
        : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken) =>
            Task.FromResult(handler(request, cancellationToken));
    }
}
