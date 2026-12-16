using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using VibeTable.Contracts;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class GitHubPluginPackageSourceTests
{
    private const string PackageName = "weread-notes-dashboard-1.0.0.vtplugin";
    private const int MaxChecksumBytes = 4096;
    private const string GitHubDownload = "https://github.com/FelixJI/VibeTable-WeRead-Notes-Dashboard/releases/download/v1.0.0/"
        + PackageName;
    private const string CodebergAttachmentUuid = "6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5";
    private const string CodebergPackage = "https://codeberg.org/felix/plugins/releases/download/v1.2.0/" + PackageName;
    private const string RepoDownload = "https://github.com/FelixJI/repo/releases/download/v1.0.0/" + PackageName;

    [TestMethod]
    [DataRow("FelixJI/VibeTable-WeRead-Notes-Dashboard", "GitHub", "FelixJI/VibeTable-WeRead-Notes-Dashboard", null, null)]
    [DataRow("  FelixJI/repo.git  ", "GitHub", "FelixJI/repo", null, null)]
    [DataRow("https://github.com/FelixJI/repo", "GitHub", "FelixJI/repo", null, null)]
    [DataRow("https://github.com/FelixJI/repo.git", "GitHub", "FelixJI/repo", null, null)]
    [DataRow("github.com/FelixJI/repo/releases", "GitHub", "FelixJI/repo", null, null)]
    [DataRow("https://github.com/FelixJI/repo/releases/latest", "GitHub", "FelixJI/repo", null, null)]
    [DataRow("FelixJI/repo/releases/tag/v1.0.0", "GitHub", "FelixJI/repo", "v1.0.0", null)]
    [DataRow("https://github.com/FelixJI/repo/releases/tag/v1.0.0", "GitHub", "FelixJI/repo", "v1.0.0", null)]
    [DataRow("https://github.com/FelixJI/repo/releases/download/v1.0.0/notes.vtplugin", "GitHub", "FelixJI/repo", "v1.0.0", "notes.vtplugin")]
    [DataRow("https://github.com/FelixJI/repo/releases/latest/download/notes.vtplugin", "GitHub", "FelixJI/repo", null, "notes.vtplugin")]
    [DataRow("https://github.com:443/FelixJI/repo/releases/tag/v1.0.0", "GitHub", "FelixJI/repo", "v1.0.0", null)]
    [DataRow("https://codeberg.org/felix/plugins", "Codeberg", "felix/plugins", null, null)]
    [DataRow("codeberg.org/felix.j/plugins.git/releases/tag/v1.2.0", "Codeberg", "felix.j/plugins", "v1.2.0", null)]
    [DataRow("https://codeberg.org/felix/plugins/releases/latest/download/plugin.vtplugin", "Codeberg", "felix/plugins", null, "plugin.vtplugin")]
    public void ParserAcceptsRepositoryReleaseAndAssetReferences(
        string value,
        string host,
        string slug,
        string? tag,
        string? assetName)
    {
        RemotePluginReleaseReference reference = RemotePluginReleaseReference.Parse(value);

        Assert.AreEqual(Enum.Parse<PluginReleaseHost>(host), reference.Host);
        Assert.AreEqual(slug, reference.Slug);
        Assert.AreEqual(tag, reference.Tag);
        Assert.AreEqual(assetName, reference.AssetName);
        Assert.IsNull(reference.Mirror);
    }

    [TestMethod]
    [DataRow("https://ghfast.top/https://github.com/FelixJI/repo/releases/tag/v1.0.0", "https://ghfast.top/", "v1.0.0")]
    [DataRow("https://ghproxy.net/https://github.com/FelixJI/repo", "https://ghproxy.net/", null)]
    [DataRow("HTTPS://GH-PROXY.COM/https://github.com/FelixJI/repo/releases/download/v1.0.0/notes.vtplugin", "https://gh-proxy.com/", "v1.0.0")]
    public void ParserKeepsThePastedGitHubMirrorOnTheReference(string value, string mirror, string? tag)
    {
        RemotePluginReleaseReference reference = RemotePluginReleaseReference.Parse(value);

        Assert.AreEqual(PluginReleaseHost.GitHub, reference.Host);
        Assert.AreEqual("FelixJI/repo", reference.Slug);
        Assert.AreEqual(tag, reference.Tag);
        Assert.AreEqual(mirror, reference.Mirror);
    }

    [TestMethod]
    [DataRow("")]
    [DataRow("   ")]
    [DataRow("owner")]
    [DataRow("owner/repo/branches/main")]
    [DataRow("https://example.com/owner/repo")]
    [DataRow("http://github.com/owner/repo")]
    [DataRow("https://gitlab.com/owner/repo")]
    [DataRow("https://github.com/owner/repo?tab=releases")]
    [DataRow("https://github.com/owner/repo#releases")]
    [DataRow("https://user@github.com/owner/repo")]
    [DataRow("https://github.com/-owner/repo")]
    [DataRow("https://github.com/owner/repo/releases/download/v1.0.0")]
    [DataRow("https://github.com/owner/repo/releases/download/v1.0.0/plugin.zip")]
    [DataRow("https://github.com/owner/repo/releases/download/v1.0.0/..")]
    [DataRow("https://github.com/owner/repo/releases/download/v1.0.0/a%2Fb.vtplugin")]
    [DataRow("https://github.com/owner/repo/releases/tag/")]
    [DataRow("https://github.com/owner/repo/releases/latest/download/")]
    [DataRow("https://github.com/owner/repo/releases/tag/v1.0.0/extra")]
    [DataRow("https://ghfast.top/https://ghproxy.net/https://github.com/owner/repo")]
    [DataRow("https://ghfast.top/https://codeberg.org/owner/repo")]
    [DataRow("https://ghproxy.net/codeberg.org/owner/repo")]
    [DataRow("https://ghfast.top")]
    [DataRow("https://ghfast.top//https://github.com/owner/repo")]
    [DataRow("https://github.com:8443/owner/repo")]
    [DataRow("https://codeberg.org:8443/owner/repo")]
    [DataRow("https://ghfast.top:8443/https://github.com/owner/repo")]
    public void ParserRejectsUnsupportedSources(string value)
    {
        GitHubPluginSourceException exception = Assert.ThrowsExactly<GitHubPluginSourceException>(
            () => RemotePluginReleaseReference.Parse(value));

        Assert.AreEqual("PLUGIN_GITHUB_REPOSITORY_INVALID", exception.Code);
    }

    [TestMethod]
    public void ParserRejectsOversizedSources()
    {
        GitHubPluginSourceException exception = Assert.ThrowsExactly<GitHubPluginSourceException>(
            () => RemotePluginReleaseReference.Parse("owner/" + new string('a', 1100)));

        Assert.AreEqual("PLUGIN_GITHUB_REPOSITORY_INVALID", exception.Code);
    }

    [TestMethod]
    public async Task DownloadUsesConfiguredGitHubProxyAndDeletesLeaseOnDispose()
    {
        byte[] package = Encoding.UTF8.GetBytes("verified plugin package");
        string digest = Sha256(package);
        var handler = new RecordingHandler(request =>
        {
            if (request.RequestUri!.Host == "api.github.com")
            {
                return JsonResponse(GitHubRelease(package.Length, digest, GitHubDownload));
            }
            Assert.AreEqual(
                "https://ghproxy.net/" + GitHubDownload,
                request.RequestUri.AbsoluteUri);
            return Bytes(package);
        });
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(
                root,
                () => new AppPreferences(false, false, AppSettingsUpdateProxyOption.GhproxyNet),
                http);
            string path;
            using (DownloadedPluginPackage lease = await source.DownloadAsync(
                       "FelixJI/VibeTable-WeRead-Notes-Dashboard",
                       CancellationToken.None))
            {
                path = lease.Path;
                Assert.IsTrue(File.Exists(path));
                Assert.AreEqual(digest, lease.Sha256);
                Assert.AreEqual("v1.0.0", lease.TagName);
                Assert.AreEqual(PackageName, lease.AssetName);
                Assert.AreEqual("FelixJI/VibeTable-WeRead-Notes-Dashboard", lease.Repository);
            }

            Assert.IsFalse(File.Exists(path));
            Assert.AreEqual(2, handler.Requests.Count);
            Assert.AreEqual("https://api.github.com/repos/FelixJI/VibeTable-WeRead-Notes-Dashboard/releases/latest",
                handler.Requests[0].RequestUri.AbsoluteUri);
            Assert.AreEqual("application/vnd.github+json", handler.Requests[0].Accept);
            Assert.AreEqual("2022-11-28", handler.Requests[0].ApiVersion);
            Assert.IsTrue(handler.Requests.All(request => request.Authorization is null),
                "the public channel never carries a token");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public async Task PinnedTagAndAssetRequestsHitTheTagEndpointAndTheDirectAsset()
    {
        byte[] package = Encoding.UTF8.GetBytes("pinned package");
        string digest = Sha256(package);
        var handler = new RecordingHandler(request =>
        {
            if (request.RequestUri!.Host == "api.github.com")
            {
                Assert.AreEqual(
                    "https://api.github.com/repos/FelixJI/repo/releases/tags/v1.0.0",
                    request.RequestUri.AbsoluteUri);
                return JsonResponse(GitHubRelease(package.Length, digest, RepoDownload, tag: "v1.0.0"));
            }
            Assert.AreEqual(RepoDownload, request.RequestUri.AbsoluteUri);
            return Bytes(package);
        });
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(root, () => AppPreferences.Default, http);

            using DownloadedPluginPackage lease = await source.DownloadAsync(
                "https://github.com/FelixJI/repo/releases/download/v1.0.0/" + PackageName,
                CancellationToken.None);

            Assert.AreEqual(digest, lease.Sha256);
            Assert.AreEqual("v1.0.0", lease.TagName);
            Assert.AreEqual(2, handler.Requests.Count);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    [DataRow("https://ghfast.top/", AppSettingsUpdateProxyOption.Direct)]
    [DataRow("https://ghfast.top/", AppSettingsUpdateProxyOption.GhproxyNet)]
    [DataRow("https://ghproxy.net/", AppSettingsUpdateProxyOption.Custom)]
    [DataRow("https://gh-proxy.com/", AppSettingsUpdateProxyOption.GhProxyCom)]
    public async Task PastedMirrorRoutesTheGitHubAssetDownloadWithoutReadingOrChangingPreferences(
        string mirror,
        string configuredProxy)
    {
        byte[] package = Encoding.UTF8.GetBytes("wrapped package");
        string digest = Sha256(package);
        var handler = new RecordingHandler(request =>
        {
            if (request.RequestUri!.Host == "api.github.com")
            {
                Assert.AreEqual(
                    "https://api.github.com/repos/FelixJI/repo/releases/tags/v1.0.0",
                    request.RequestUri.AbsoluteUri);
                return JsonResponse(GitHubRelease(package.Length, digest, RepoDownload, tag: "v1.0.0"));
            }
            return Bytes(package);
        });
        using var http = new HttpClient(handler);
        string root = NewRoot();
        int preferenceReads = 0;
        AppPreferences PreferenceReader()
        {
            preferenceReads++;
            return new AppPreferences(false, false, configuredProxy, "https://mirror.example/");
        }
        try
        {
            using var source = new GitHubPluginPackageSource(root, PreferenceReader, http);

            using DownloadedPluginPackage lease = await source.DownloadAsync(
                mirror + "https://github.com/FelixJI/repo/releases/download/v1.0.0/" + PackageName,
                CancellationToken.None);

            Assert.AreEqual(digest, lease.Sha256);
            Assert.AreEqual("v1.0.0", lease.TagName);
            Assert.AreEqual(2, handler.Requests.Count);
            Assert.AreEqual("api.github.com", handler.Requests[0].RequestUri.Host);
            Assert.AreEqual(mirror + RepoDownload, handler.Requests[1].RequestUri.AbsoluteUri);
            // The pasted mirror overrides this download only: the persisted
            // update-proxy setting is never consulted, so it cannot change.
            Assert.AreEqual(0, preferenceReads);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    [DataRow(AppSettingsUpdateProxyOption.Auto, RepoDownload)]
    [DataRow(AppSettingsUpdateProxyOption.Direct, RepoDownload)]
    [DataRow(AppSettingsUpdateProxyOption.GhProxyCom, "https://gh-proxy.com/" + RepoDownload)]
    [DataRow(AppSettingsUpdateProxyOption.GhFastTop, "https://ghfast.top/" + RepoDownload)]
    [DataRow(AppSettingsUpdateProxyOption.GhproxyNet, "https://ghproxy.net/" + RepoDownload)]
    [DataRow(AppSettingsUpdateProxyOption.Custom, "https://mirror.example/" + RepoDownload)]
    public async Task WithoutAPastedMirrorTheGitHubAssetFollowsTheConfiguredProxy(
        string proxy,
        string expectedDownload)
    {
        byte[] package = Encoding.UTF8.GetBytes("routed package");
        string digest = Sha256(package);
        var handler = new RecordingHandler(request =>
            request.RequestUri!.Host == "api.github.com"
                ? JsonResponse(GitHubRelease(package.Length, digest, RepoDownload, tag: "v1.0.0"))
                : Bytes(package));
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(
                root,
                () => new AppPreferences(false, false, proxy, "https://mirror.example/"),
                http);

            using DownloadedPluginPackage lease = await source.DownloadAsync(
                "FelixJI/repo/releases/tag/v1.0.0",
                CancellationToken.None);

            Assert.AreEqual(digest, lease.Sha256);
            Assert.AreEqual(2, handler.Requests.Count);
            Assert.AreEqual("https://api.github.com/repos/FelixJI/repo/releases/tags/v1.0.0",
                handler.Requests[0].RequestUri.AbsoluteUri);
            Assert.AreEqual(expectedDownload, handler.Requests[1].RequestUri.AbsoluteUri);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    [DataRow("https://github.com/FelixJI/repo/releases/tag/v2.0.0", "PLUGIN_GITHUB_TAG_MISMATCH")]
    [DataRow("https://github.com/FelixJI/repo/releases/latest/download/other.vtplugin", "PLUGIN_GITHUB_ASSET_NAME_MISMATCH")]
    [DataRow("https://ghproxy.net/https://github.com/FelixJI/repo/releases/download/v2.0.0/" + PackageName, "PLUGIN_GITHUB_TAG_MISMATCH")]
    [DataRow("https://codeberg.org/felix/plugins/releases/download/v2.0.0/" + PackageName, "PLUGIN_CODEBERG_TAG_MISMATCH")]
    public async Task RequestedTagOrAssetNameMismatchFailsClosedBeforeAnyDownload(
        string source,
        string expectedCode)
    {
        byte[] package = Encoding.UTF8.GetBytes("mismatch package");
        string digest = Sha256(package);
        var handler = new RecordingHandler(request =>
        {
            if (request.RequestUri!.Host == "api.github.com")
                return JsonResponse(GitHubRelease(package.Length, digest, RepoDownload, tag: "v1.0.0"));
            return JsonResponse(CodebergRelease("v1.2.0", CodebergAssets(package, digest, CodebergPackage)));
        });
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var packageSource = new GitHubPluginPackageSource(root, () => AppPreferences.Default, http);

            GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(
                () => packageSource.DownloadAsync(source, CancellationToken.None));

            Assert.AreEqual(expectedCode, exception.Code);
            Assert.AreEqual(1, handler.Requests.Count);
            Assert.AreEqual(0, Directory.GetFiles(root).Length);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    [DataRow("https://evil.example/" + PackageName)]
    [DataRow("http://github.com/FelixJI/repo/releases/download/v1.0.0/" + PackageName)]
    [DataRow("https://github.com:8443/FelixJI/repo/releases/download/v1.0.0/" + PackageName)]
    [DataRow("https://github.com/other/repo/releases/download/v1.0.0/" + PackageName)]
    [DataRow("https://github.com/FelixJI/repo/releases/download/v0.9.0/" + PackageName)]
    [DataRow("https://github.com/FelixJI/repo/releases/download/v1.0.0/other.vtplugin")]
    [DataRow("https://github.com/FelixJI/repo/releases/download/v1.0.0/" + PackageName + "?download=1")]
    public async Task UntrustedGitHubDownloadUrlsAreRejectedBeforeAnyDownload(string downloadUrl)
    {
        byte[] package = Encoding.UTF8.GetBytes("untrusted package");
        var handler = new RecordingHandler(request =>
            JsonResponse(GitHubRelease(package.Length, Sha256(package), downloadUrl)));
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(root, () => AppPreferences.Default, http);

            GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(
                () => source.DownloadAsync("FelixJI/repo", CancellationToken.None));

            Assert.AreEqual("PLUGIN_GITHUB_DOWNLOAD_URL_UNTRUSTED", exception.Code);
            Assert.AreEqual(1, handler.Requests.Count);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    [DataRow("missing-sidecar", "PLUGIN_CODEBERG_CHECKSUM_ASSET_INVALID")]
    [DataRow("empty-sidecar", "PLUGIN_CODEBERG_CHECKSUM_ASSET_INVALID")]
    [DataRow("oversized-sidecar", "PLUGIN_CODEBERG_CHECKSUM_ASSET_INVALID")]
    [DataRow("sidecar-names-other-file", "PLUGIN_CODEBERG_CHECKSUM_INVALID")]
    [DataRow("sidecar-has-two-lines", "PLUGIN_CODEBERG_CHECKSUM_INVALID")]
    [DataRow("sidecar-not-utf8", "PLUGIN_CODEBERG_CHECKSUM_INVALID")]
    [DataRow("sidecar-url-untrusted", "PLUGIN_CODEBERG_DOWNLOAD_URL_UNTRUSTED")]
    [DataRow("sidecar-url-nonstandard-port", "PLUGIN_CODEBERG_DOWNLOAD_URL_UNTRUSTED")]
    [DataRow("package-mismatches-sidecar", "PLUGIN_CODEBERG_DIGEST_MISMATCH")]
    public async Task CodebergWithoutAValidMatchingSidecarFailsClosed(
        string variant,
        string expectedCode)
    {
        byte[] package = Encoding.UTF8.GetBytes("codeberg package");
        string digest = Sha256(package);
        byte[] sidecar = Encoding.UTF8.GetBytes($"{digest}  {PackageName}\n");
        string sidecarUrl = CodebergPackage + ".sha256";
        switch (variant)
        {
            case "missing-sidecar":
                sidecarUrl = "";
                break;
            case "empty-sidecar":
                sidecar = [];
                break;
            case "oversized-sidecar":
                sidecar = new byte[MaxChecksumBytes + 1];
                break;
            case "sidecar-names-other-file":
                sidecar = Encoding.UTF8.GetBytes($"{digest}  other.vtplugin\n");
                break;
            case "sidecar-has-two-lines":
                sidecar = Encoding.UTF8.GetBytes($"{digest}  {PackageName}\n{digest}  {PackageName}\n");
                break;
            case "sidecar-not-utf8":
                sidecar = [0xFF, 0xFE, 0x00];
                break;
            case "sidecar-url-untrusted":
                sidecarUrl = "https://evil.example/" + PackageName + ".sha256";
                break;
            case "sidecar-url-nonstandard-port":
                sidecarUrl = "https://codeberg.org:8443/felix/plugins/releases/download/v1.2.0/" + PackageName + ".sha256";
                break;
            case "package-mismatches-sidecar":
                sidecar = Encoding.UTF8.GetBytes($"{new string('b', 64)}  {PackageName}\n");
                break;
        }
        string assets = Asset(PackageName, package.Length, CodebergPackage)
            + (sidecarUrl.Length == 0 ? "" : "," + Asset(PackageName + ".sha256", sidecar.Length, sidecarUrl));
        var handler = new RecordingHandler(request =>
        {
            string path = request.RequestUri!.AbsolutePath;
            if (path.StartsWith("/api/v1/repos/", StringComparison.Ordinal))
                return JsonResponse(CodebergRelease("v1.2.0", assets));
            if (path == "/felix/plugins/releases/download/v1.2.0/" + PackageName + ".sha256")
                return Bytes(sidecar);
            Assert.AreEqual("/felix/plugins/releases/download/v1.2.0/" + PackageName, path);
            return Bytes(package);
        });
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(
                root,
                () => new AppPreferences(false, false, AppSettingsUpdateProxyOption.GhproxyNet),
                http);

            GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(
                () => source.DownloadAsync("https://codeberg.org/felix/plugins/releases/tag/v1.2.0", CancellationToken.None));

            Assert.AreEqual(expectedCode, exception.Code);
            Assert.IsTrue(handler.Requests.All(request => request.RequestUri.Host == "codeberg.org" && request.RequestUri.IsDefaultPort));
            Assert.AreEqual(0, Directory.GetFiles(root).Length);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    [DataRow(true)]
    [DataRow(false)]
    public async Task CodebergDownloadsDirectlyWithSidecarChecksumIgnoringGitHubProxy(bool attachmentUuidSidecar)
    {
        byte[] package = Encoding.UTF8.GetBytes("codeberg package");
        string digest = Sha256(package);
        byte[] sidecar = Encoding.UTF8.GetBytes($"{digest} *{PackageName}\r\n");
        string sidecarUrl = attachmentUuidSidecar
            ? $"https://codeberg.org/attachments/{CodebergAttachmentUuid}"
            : CodebergPackage + ".sha256";
        string assets = Asset(PackageName, package.Length, CodebergPackage)
            + "," + Asset(PackageName + ".sha256", sidecar.Length, sidecarUrl);
        var handler = new RecordingHandler(request =>
        {
            Assert.AreEqual("codeberg.org", request.RequestUri!.Host);
            if (request.RequestUri.AbsolutePath.StartsWith("/api/v1/repos/", StringComparison.Ordinal))
            {
                Assert.AreEqual("application/json", request.Headers.Accept.Single().MediaType);
                Assert.IsFalse(request.Headers.Contains("X-GitHub-Api-Version"));
                return JsonResponse(CodebergRelease("v1.2.0", assets));
            }
            return Bytes(request.RequestUri.AbsolutePath.EndsWith(PackageName, StringComparison.Ordinal) ? package : sidecar);
        });
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(
                root,
                () => new AppPreferences(false, false, AppSettingsUpdateProxyOption.GhproxyNet),
                http);

            using DownloadedPluginPackage lease = await source.DownloadAsync(
                "codeberg.org/felix/plugins/releases/tag/v1.2.0",
                CancellationToken.None);

            Assert.AreEqual(digest, lease.Sha256);
            Assert.AreEqual("v1.2.0", lease.TagName);
            Assert.AreEqual(PackageName, lease.AssetName);
            Assert.AreEqual("felix/plugins", lease.Repository);
            Assert.IsTrue(File.Exists(lease.Path));
            Assert.AreEqual(3, handler.Requests.Count);
            Assert.AreEqual("https://codeberg.org/api/v1/repos/felix/plugins/releases/tags/v1.2.0",
                handler.Requests[0].RequestUri.AbsoluteUri);
            Assert.AreEqual(sidecarUrl, handler.Requests[1].RequestUri.AbsoluteUri);
            Assert.AreEqual(CodebergPackage, handler.Requests[2].RequestUri.AbsoluteUri);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    [DataRow(true, "PLUGIN_GITHUB_RELEASE_INVALID")]
    [DataRow(false, "PLUGIN_GITHUB_ASSET_AMBIGUOUS")]
    public async Task DraftOrAmbiguousReleasesFailClosed(bool draft, string expectedCode)
    {
        byte[] package = Encoding.UTF8.GetBytes("ambiguous package");
        string digest = Sha256(package);
        string assets = Asset(PackageName, package.Length, GitHubDownload, "uploaded", "sha256:" + digest)
            + "," + Asset("other.vtplugin", package.Length, GitHubDownload, "uploaded", "sha256:" + digest);
        var handler = new RecordingHandler(request =>
            JsonResponse(GitHubRelease(package.Length, digest, GitHubDownload, draft: draft, assets: assets)));
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(root, () => AppPreferences.Default, http);

            GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(
                () => source.DownloadAsync("owner/repo", CancellationToken.None));

            Assert.AreEqual(expectedCode, exception.Code);
            Assert.AreEqual(1, handler.Requests.Count);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    [DataRow("owner/repo", "PLUGIN_GITHUB_RELEASE_INVALID")]
    [DataRow("codeberg.org/felix/plugins", "PLUGIN_CODEBERG_RELEASE_INVALID")]
    public async Task NonIsoPublishedAtIsInvalidMetadataOnBothHosts(string source, string expectedCode)
    {
        byte[] package = Encoding.UTF8.GetBytes("timestamp package");
        string digest = Sha256(package);
        string numeric = "\"published_at\": 1750000000";
        var handler = new RecordingHandler(request =>
        {
            if (request.RequestUri!.Host == "api.github.com")
                return JsonResponse(GitHubRelease(package.Length, digest, RepoDownload)
                    .Replace("\"published_at\": \"2026-08-10T00:00:00Z\"", numeric));
            return JsonResponse(CodebergRelease("v1.2.0", Asset(PackageName, package.Length, CodebergPackage))
                .Replace("\"published_at\": \"2026-05-01T10:00:00Z\"", numeric));
        });
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var packageSource = new GitHubPluginPackageSource(root, () => AppPreferences.Default, http);

            GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(
                () => packageSource.DownloadAsync(source, CancellationToken.None));

            Assert.AreEqual(expectedCode, exception.Code);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public async Task DigestMismatchFailsClosedAndRemovesPartialDownload()
    {
        byte[] package = Encoding.UTF8.GetBytes("changed package");
        string expected = new('a', 64);
        var handler = new RecordingHandler(request =>
            request.RequestUri!.Host == "api.github.com"
                ? JsonResponse(GitHubRelease(package.Length, expected, GitHubDownload))
                : Bytes(package));
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(root, () => AppPreferences.Default, http);

            GitHubPluginSourceException exception =
                await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(() =>
                    source.DownloadAsync("FelixJI/VibeTable-WeRead-Notes-Dashboard", CancellationToken.None));

            Assert.AreEqual("PLUGIN_GITHUB_DIGEST_MISMATCH", exception.Code);
            Assert.AreEqual(0, Directory.GetFiles(root).Length);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    [DataRow("https://github.com/owner/repo", HttpStatusCode.NotFound, "PLUGIN_GITHUB_RELEASE_NOT_FOUND")]
    [DataRow("https://github.com/owner/repo", HttpStatusCode.Forbidden, "PLUGIN_GITHUB_RELEASE_HTTP_FAILED")]
    [DataRow("https://codeberg.org/owner/repo", HttpStatusCode.NotFound, "PLUGIN_CODEBERG_RELEASE_NOT_FOUND")]
    public async Task ReleaseLookupFailuresMapToHostSpecificCodes(
        string source,
        HttpStatusCode status,
        string expectedCode)
    {
        var handler = new RecordingHandler(_ => new HttpResponseMessage(status));
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var packageSource = new GitHubPluginPackageSource(root, () => AppPreferences.Default, http);

            GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(
                () => packageSource.DownloadAsync(source, CancellationToken.None));

            Assert.AreEqual(expectedCode, exception.Code);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    [DataRow("https://codeberg.org/felix/plugins", HttpStatusCode.Found,
        "https://codeberg.org/felix/plugins/releases/latest", "PLUGIN_CODEBERG_RELEASE_REDIRECT_REJECTED", 1)]
    [DataRow("FelixJI/repo", HttpStatusCode.MovedPermanently,
        "https://evil.example/repos/FelixJI/repo/releases/latest", "PLUGIN_GITHUB_RELEASE_REDIRECT_REJECTED", 1)]
    [DataRow("FelixJI/repo", HttpStatusCode.MovedPermanently,
        "http://api.github.com/repositories/1/releases/latest", "PLUGIN_GITHUB_RELEASE_REDIRECT_REJECTED", 1)]
    [DataRow("FelixJI/repo", HttpStatusCode.MovedPermanently,
        "https://api.github.com:8443/repositories/1/releases/latest", "PLUGIN_GITHUB_RELEASE_REDIRECT_REJECTED", 1)]
    [DataRow("FelixJI/repo", HttpStatusCode.MovedPermanently,
        "https://api.github.com/repositories/1/releases/tags/other", "PLUGIN_GITHUB_RELEASE_REDIRECT_REJECTED", 1)]
    [DataRow("FelixJI/repo", HttpStatusCode.MovedPermanently,
        "https://api.github.com/repos/FelixJI/repo/releases/latest?per_page=1", "PLUGIN_GITHUB_RELEASE_REDIRECT_REJECTED", 1)]
    [DataRow("FelixJI/repo", HttpStatusCode.MovedPermanently,
        "https://github.com/FelixJI/repo/releases/latest", "PLUGIN_GITHUB_RELEASE_REDIRECT_REJECTED", 1)]
    // Every hop is official, but the chain exceeds the bounded hop count.
    [DataRow("FelixJI/repo", HttpStatusCode.TemporaryRedirect,
        "https://api.github.com/repositories/1/releases/latest", "PLUGIN_GITHUB_RELEASE_REDIRECT_REJECTED", 3)]
    public async Task MetadataRedirectsAreRefusedWithoutFollowing(
        string source,
        HttpStatusCode status,
        string location,
        string expectedCode,
        int expectedRequests)
    {
        var handler = new RecordingHandler(request => request.RequestUri!.AbsolutePath
                .Contains("/releases/download/", StringComparison.Ordinal)
            ? Bytes(Encoding.UTF8.GetBytes("package"))
            : new HttpResponseMessage(status)
            {
                Headers = { Location = new Uri(location, UriKind.RelativeOrAbsolute) },
            });
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var packageSource = new GitHubPluginPackageSource(root, () => AppPreferences.Default, http);

            GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(
                () => packageSource.DownloadAsync(source, CancellationToken.None));

            Assert.AreEqual(expectedCode, exception.Code);
            // Only the official API endpoint was contacted, never the redirect target.
            Assert.AreEqual(expectedRequests, handler.Requests.Count);
            Assert.IsTrue(handler.Requests.All(sent =>
                sent.RequestUri.Host is "api.github.com" or "codeberg.org"
                && sent.RequestUri.AbsolutePath.Contains("/releases/", StringComparison.Ordinal)
                && !sent.RequestUri.AbsolutePath.Contains("/releases/download/", StringComparison.Ordinal)));
            Assert.AreEqual(0, Directory.GetFiles(root).Length);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    [DataRow("FelixJI/repo", "https://api.github.com/repositories/123/releases/latest", "new-owner/plugins", true)]
    [DataRow("FelixJI/repo/releases/tag/v1.0.0", "/repositories/123/releases/tags/v1.0.0", "new-owner/plugins", true)]
    [DataRow("FelixJI/repo", "https://api.github.com/repos/new-owner/plugins/releases/latest", "new-owner/plugins", true)]
    [DataRow("FelixJI/repo", "https://api.github.com/repos/new-owner/plugins/releases/latest", "other/plugins", false)]
    // Without the official redirect the canonical coordinates stay untrusted.
    [DataRow("FelixJI/repo", null, "new-owner/plugins", false)]
    public async Task CanonicalRepositoryIsTrustedOnlyAfterTheOfficialRenameRedirect(
        string source,
        string? location,
        string canonicalSlug,
        bool accepted)
    {
        byte[] package = Encoding.UTF8.GetBytes("renamed repository package");
        string digest = Sha256(package);
        string canonicalDownload = $"https://github.com/{canonicalSlug}/releases/download/v1.0.0/{PackageName}";
        var handler = new RecordingHandler(request =>
        {
            string path = request.RequestUri!.AbsolutePath;
            if (path.Contains("/releases/download/", StringComparison.Ordinal))
            {
                return Bytes(package);
            }
            // GitHub answers a renamed or transferred repository once: only the
            // typed coordinates redirect, the official target serves the release.
            return location is not null
                && path.StartsWith("/repos/FelixJI/repo/releases/", StringComparison.Ordinal)
                ? new HttpResponseMessage(HttpStatusCode.MovedPermanently)
                {
                    Headers = { Location = new Uri(location, UriKind.RelativeOrAbsolute) },
                }
                : JsonResponse(GitHubRelease(package.Length, digest, canonicalDownload));
        });
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var packageSource = new GitHubPluginPackageSource(root, () => AppPreferences.Default, http);

            if (!accepted)
            {
                GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(
                    () => packageSource.DownloadAsync(source, CancellationToken.None));

                Assert.AreEqual("PLUGIN_GITHUB_DOWNLOAD_URL_UNTRUSTED", exception.Code);
                Assert.IsTrue(handler.Requests.All(sent => sent.RequestUri.Host == "api.github.com"));
                return;
            }

            using DownloadedPluginPackage downloaded = await packageSource.DownloadAsync(source, CancellationToken.None);

            Assert.AreEqual("FelixJI/repo", downloaded.Repository);
            Assert.AreEqual(digest, downloaded.Sha256);
            // Metadata, the one verified official hop, then the canonical package URL.
            Assert.AreEqual(3, handler.Requests.Count);
            Assert.AreEqual("api.github.com", handler.Requests[1].RequestUri.Host);
            Assert.AreEqual(canonicalDownload, handler.Requests[^1].RequestUri.AbsoluteUri);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    [DataRow("https://attachments-eu.example/felix/plugins/releases/download/v1.2.0/" + PackageName + ".sha256")]
    [DataRow("/attachments/" + CodebergAttachmentUuid)]
    public async Task CodebergChecksumRedirectsAreRefusedWithoutFollowing(string location)
    {
        byte[] package = Encoding.UTF8.GetBytes("codeberg package");
        string digest = Sha256(package);
        var handler = new RecordingHandler(request =>
        {
            string path = request.RequestUri!.AbsolutePath;
            if (path.Contains("/api/v1/", StringComparison.Ordinal))
            {
                return JsonResponse(CodebergRelease("v1.2.0", CodebergAssets(package, digest, CodebergPackage)));
            }
            return path.EndsWith(".sha256", StringComparison.Ordinal)
                ? new HttpResponseMessage(HttpStatusCode.Found)
                {
                    Headers = { Location = new Uri(location, UriKind.RelativeOrAbsolute) },
                }
                : Bytes(package);
        });
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var packageSource = new GitHubPluginPackageSource(root, () => AppPreferences.Default, http);

            GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(
                () => packageSource.DownloadAsync("https://codeberg.org/felix/plugins", CancellationToken.None));

            Assert.AreEqual("PLUGIN_CODEBERG_CHECKSUM_REDIRECT_REJECTED", exception.Code);
            // Metadata then the sidecar: the redirect target is never contacted
            // and the package is not downloaded without its authoritative digest.
            Assert.AreEqual(2, handler.Requests.Count);
            Assert.IsTrue(handler.Requests.All(sent => sent.RequestUri.Host == "codeberg.org"));
            Assert.AreEqual(0, Directory.GetFiles(root).Length);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    private static string Sha256(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();

    private const string PrivateToken = "github_pat_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE";
    private const string PrivateAssetApi = "https://api.github.com/repos/FelixJI/repo/releases/assets/4242";
    private const string SignedCdn =
        "https://release-assets.githubusercontent.com/github-release-assets/4242/plugin.vtplugin?X-Amz-Signature=fake";

    private static GitHubPrivateReleaseAuthorizations Authorized(params string[] slugs)
    {
        var authorizations = new GitHubPrivateReleaseAuthorizations();
        foreach (string slug in slugs)
        {
            string[] parts = slug.Split('/');
            authorizations.Grant(parts[0], parts[1], PrivateToken);
        }
        return authorizations;
    }

    private static HttpResponseMessage Status(HttpStatusCode status) => new(status)
    {
        Content = new StringContent(""),
    };

    private static HttpResponseMessage Redirect(string location) => new(HttpStatusCode.Found)
    {
        Content = new ByteArrayContent([]),
        Headers = { Location = new Uri(location, UriKind.RelativeOrAbsolute) },
    };

    private static string PrivateAsset(byte[] package, string digest, string url = RepoDownload) =>
        Asset(PackageName, package.Length, url, "uploaded", "sha256:" + digest, id: 4242);

    [TestMethod]
    [DataRow(false)] // 302 → signed CDN URL
    [DataRow(true)] // direct 200 with the bytes
    public async Task AuthorizedPrivateRepositoryDownloadsThroughTheOfficialAssetApiOnly(bool direct)
    {
        byte[] package = Encoding.UTF8.GetBytes("private plugin package");
        string digest = Sha256(package);
        int preferenceReads = 0;
        var handler = new RecordingHandler(request =>
        {
            string path = request.RequestUri!.AbsolutePath;
            if (path == "/repos/FelixJI/repo/releases/tags/v1.0.0")
                return JsonResponse(GitHubRelease(package.Length, digest, RepoDownload, assets: PrivateAsset(package, digest)));
            if (path == "/repos/FelixJI/repo/releases/assets/4242")
                return direct ? Bytes(package) : Redirect(SignedCdn);
            Assert.AreEqual("release-assets.githubusercontent.com", request.RequestUri.Host, "unexpected " + request.RequestUri);
            return Bytes(package);
        });
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(
                root,
                () => { preferenceReads++; return new AppPreferences(false, false, AppSettingsUpdateProxyOption.GhproxyNet); },
                http,
                findPrivateGrant: Authorized("felixji/REPO").Find);

            using DownloadedPluginPackage lease = await source.DownloadAsync(
                "https://github.com/FelixJI/repo/releases/tag/v1.0.0", CancellationToken.None);

            Assert.AreEqual(digest, lease.Sha256);
            Assert.AreEqual("v1.0.0", lease.TagName);
            Assert.AreEqual(PackageName, lease.AssetName);
            Assert.AreEqual(0, preferenceReads, "private assets never consult the download proxy preference");
            Assert.AreEqual(direct ? 2 : 3, handler.Requests.Count);
            SentRequest metadata = handler.Requests[0];
            Assert.AreEqual("https://api.github.com/repos/FelixJI/repo/releases/tags/v1.0.0", metadata.RequestUri.AbsoluteUri);
            Assert.AreEqual("Bearer " + PrivateToken, metadata.Authorization);
            Assert.AreEqual("application/vnd.github+json", metadata.Accept);
            SentRequest assetApi = handler.Requests[1];
            Assert.AreEqual(PrivateAssetApi, assetApi.RequestUri.AbsoluteUri);
            Assert.AreEqual("Bearer " + PrivateToken, assetApi.Authorization);
            Assert.AreEqual("application/octet-stream", assetApi.Accept);
            Assert.AreEqual("2022-11-28", assetApi.ApiVersion);
            if (!direct)
            {
                Assert.AreEqual(SignedCdn, handler.Requests[2].RequestUri.AbsoluteUri);
                Assert.IsNull(handler.Requests[2].Authorization, "the signed CDN request carries no token");
            }
            Assert.IsTrue(
                handler.Requests.All(request => request.Authorization is null || request.RequestUri.Host == "api.github.com"),
                "the token only ever travels to api.github.com");
            Assert.IsFalse(File.Exists(lease.Path + ".download"));
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    [DataRow("https://evil.example/asset")]
    [DataRow("http://release-assets.githubusercontent.com/asset")]
    [DataRow("https://release-assets.githubusercontent.com:8443/asset")]
    [DataRow("https://user@release-assets.githubusercontent.com/asset")]
    [DataRow("https://release-assets.githubusercontent.com/asset#fragment")]
    [DataRow("https://github.com/FelixJI/repo/releases/download/v1.0.0/" + PackageName)]
    [DataRow("https://api.github.com/repos/FelixJI/repo/releases/assets/9999")]
    [DataRow("/github-release-assets/4242")]
    public async Task PrivateAssetRedirectsToUntrustedTargetsAreRefusedWithoutFollowing(string location)
    {
        byte[] package = Encoding.UTF8.GetBytes("private plugin package");
        string digest = Sha256(package);
        var handler = new RecordingHandler(request =>
        {
            if (request.RequestUri!.AbsolutePath.EndsWith("/releases/latest", StringComparison.Ordinal))
                return JsonResponse(GitHubRelease(package.Length, digest, RepoDownload, assets: PrivateAsset(package, digest)));
            if (request.RequestUri.AbsoluteUri == PrivateAssetApi) return Redirect(location);
            throw new InvalidOperationException("unexpected request " + request.RequestUri);
        });
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(
                root, () => AppPreferences.Default, http, findPrivateGrant: Authorized("FelixJI/repo").Find);

            GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(
                () => source.DownloadAsync("FelixJI/repo", CancellationToken.None));

            Assert.AreEqual("PLUGIN_GITHUB_PRIVATE_REDIRECT_REJECTED", exception.Code);
            Assert.AreEqual(2, handler.Requests.Count, "metadata and the asset API only; the target is never requested");
            Assert.AreEqual(0, Directory.GetFiles(root).Length);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public async Task PrivateAssetCdnSecondHopIsRefused()
    {
        byte[] package = Encoding.UTF8.GetBytes("private plugin package");
        string digest = Sha256(package);
        var handler = new RecordingHandler(request =>
        {
            if (request.RequestUri!.AbsolutePath.EndsWith("/releases/latest", StringComparison.Ordinal))
                return JsonResponse(GitHubRelease(package.Length, digest, RepoDownload, assets: PrivateAsset(package, digest)));
            if (request.RequestUri.AbsoluteUri == PrivateAssetApi) return Redirect(SignedCdn);
            return Redirect("https://objects.githubusercontent.com/second-hop");
        });
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(
                root, () => AppPreferences.Default, http, findPrivateGrant: Authorized("FelixJI/repo").Find);

            GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(
                () => source.DownloadAsync("FelixJI/repo", CancellationToken.None));

            Assert.AreEqual("PLUGIN_GITHUB_PRIVATE_REDIRECT_REJECTED", exception.Code);
            Assert.AreEqual(3, handler.Requests.Count, "the CDN's own redirect is not followed");
            Assert.AreEqual(0, Directory.GetFiles(root).Length);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public async Task AuthorizedPrivateRepositoryRefusesMirrorWrappedSourcesBeforeAnyRequest()
    {
        var handler = new RecordingHandler(request => throw new InvalidOperationException("unexpected request " + request.RequestUri));
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(
                root, () => AppPreferences.Default, http, findPrivateGrant: Authorized("FelixJI/repo").Find);

            GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(
                () => source.DownloadAsync("https://ghfast.top/https://github.com/FelixJI/repo", CancellationToken.None));

            Assert.AreEqual("PLUGIN_GITHUB_PRIVATE_MIRROR_REJECTED", exception.Code);
            StringAssert.Contains(exception.Message, "FelixJI/repo");
            Assert.AreEqual(0, handler.Requests.Count);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    [DataRow(HttpStatusCode.Unauthorized)]
    [DataRow(HttpStatusCode.Forbidden)]
    [DataRow(HttpStatusCode.NotFound)]
    public async Task AuthorizedPrivateRepositoryMapsMetadataRejectionsToPrivateUnauthorized(HttpStatusCode status)
    {
        var handler = new RecordingHandler(_ => Status(status));
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(
                root, () => AppPreferences.Default, http, findPrivateGrant: Authorized("FelixJI/repo").Find);

            GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(
                () => source.DownloadAsync("FelixJI/repo", CancellationToken.None));

            Assert.AreEqual("PLUGIN_GITHUB_PRIVATE_UNAUTHORIZED", exception.Code);
            Assert.AreEqual(1, handler.Requests.Count, "no fallback to the public channel");
            Assert.AreEqual("Bearer " + PrivateToken, handler.Requests[0].Authorization);
            StringAssert.Contains(exception.Message, "授权 GitHub 私有插件仓库");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    [DataRow(HttpStatusCode.NotFound)]
    [DataRow(HttpStatusCode.Forbidden)]
    public async Task PrivateAssetApiRejectionsMapToPrivateUnauthorized(HttpStatusCode status)
    {
        byte[] package = Encoding.UTF8.GetBytes("private plugin package");
        string digest = Sha256(package);
        var handler = new RecordingHandler(request =>
            request.RequestUri!.Host == "api.github.com" && request.RequestUri.AbsolutePath.EndsWith("/releases/latest", StringComparison.Ordinal)
                ? JsonResponse(GitHubRelease(package.Length, digest, RepoDownload, assets: PrivateAsset(package, digest)))
                : Status(status));
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(
                root, () => AppPreferences.Default, http, findPrivateGrant: Authorized("FelixJI/repo").Find);

            GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(
                () => source.DownloadAsync("FelixJI/repo", CancellationToken.None));

            Assert.AreEqual("PLUGIN_GITHUB_PRIVATE_UNAUTHORIZED", exception.Code);
            Assert.AreEqual(2, handler.Requests.Count);
            Assert.AreEqual(0, Directory.GetFiles(root).Length);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public async Task AuthorizedPrivateRepositoryRequiresAnApiAssetId()
    {
        byte[] package = Encoding.UTF8.GetBytes("private plugin package");
        string digest = Sha256(package);
        var handler = new RecordingHandler(_ =>
            JsonResponse(GitHubRelease(package.Length, digest, RepoDownload, assets: Asset(PackageName, package.Length, RepoDownload, "uploaded", "sha256:" + digest))));
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(
                root, () => AppPreferences.Default, http, findPrivateGrant: Authorized("FelixJI/repo").Find);

            GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(
                () => source.DownloadAsync("FelixJI/repo", CancellationToken.None));

            Assert.AreEqual("PLUGIN_GITHUB_PRIVATE_ASSET_INVALID", exception.Code);
            Assert.AreEqual(1, handler.Requests.Count, "no unauthenticated fallback to browser_download_url");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public async Task UngrantedRepositoryKeepsThePublicChannelAndPointsAtTheNativeAuthorizationEntry()
    {
        var handler = new RecordingHandler(_ => Status(HttpStatusCode.NotFound));
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(
                root, () => AppPreferences.Default, http, findPrivateGrant: Authorized("FelixJI/other").Find);

            GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(
                () => source.DownloadAsync("FelixJI/repo", CancellationToken.None));

            Assert.AreEqual("PLUGIN_GITHUB_RELEASE_NOT_FOUND", exception.Code);
            StringAssert.Contains(exception.Message, "授权 GitHub 私有插件仓库");
            Assert.IsNull(handler.Requests[0].Authorization, "a grant for another repository never applies");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public async Task AuthorizedPrivateRepositoryFollowsOneOfficialRenameHopForTheSameAssetId()
    {
        byte[] package = Encoding.UTF8.GetBytes("private plugin package");
        string digest = Sha256(package);
        string canonicalDownload = "https://github.com/FelixJI/repo-renamed/releases/download/v1.0.0/" + PackageName;
        var handler = new RecordingHandler(request =>
        {
            string path = request.RequestUri!.AbsolutePath;
            if (path == "/repos/FelixJI/repo/releases/latest")
                return Redirect("https://api.github.com/repos/FelixJI/repo-renamed/releases/latest");
            if (path == "/repos/FelixJI/repo-renamed/releases/latest")
                return JsonResponse(GitHubRelease(package.Length, digest, canonicalDownload, assets: PrivateAsset(package, digest, canonicalDownload)));
            if (path == "/repos/FelixJI/repo/releases/assets/4242")
                return Redirect("https://api.github.com/repos/FelixJI/repo-renamed/releases/assets/4242");
            if (path == "/repos/FelixJI/repo-renamed/releases/assets/4242")
                return Redirect(SignedCdn);
            return Bytes(package);
        });
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(
                root, () => AppPreferences.Default, http, findPrivateGrant: Authorized("FelixJI/repo").Find);

            using DownloadedPluginPackage lease = await source.DownloadAsync("FelixJI/repo", CancellationToken.None);

            Assert.AreEqual(digest, lease.Sha256);
            Assert.AreEqual(5, handler.Requests.Count);
            CollectionAssert.AreEqual(
                new[]
                {
                    "https://api.github.com/repos/FelixJI/repo/releases/latest",
                    "https://api.github.com/repos/FelixJI/repo-renamed/releases/latest",
                    PrivateAssetApi,
                    "https://api.github.com/repos/FelixJI/repo-renamed/releases/assets/4242",
                    SignedCdn,
                },
                handler.Requests.Select(request => request.RequestUri.AbsoluteUri).ToArray());
            CollectionAssert.AreEqual(
                new string?[] { "Bearer " + PrivateToken, "Bearer " + PrivateToken, "Bearer " + PrivateToken, "Bearer " + PrivateToken, null },
                handler.Requests.Select(request => request.Authorization).ToArray());
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public void PrivateRequestsUseADedicatedTransportThatRefusesProxiesAndAutomaticRedirects()
    {
        using var handler = GitHubPluginPackageSource.CreatePrivateHandler();
        Assert.IsFalse(handler.AllowAutoRedirect, "every private hop is validated by the source, never by the handler");
        Assert.IsFalse(handler.UseProxy, "no system or enterprise proxy may see the token or the signed URL");
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(root, () => AppPreferences.Default);
            Assert.AreNotSame(source.AuthorityTransport, source.PrivateTransport, "private requests never share the authority transport");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public async Task AuthorizedRepositoriesUseOnlyThePrivateTransportWhilePublicRequestsKeepTheSharedOne()
    {
        byte[] package = Encoding.UTF8.GetBytes("package bytes");
        const string publicDownload = "https://github.com/FelixJI/public/releases/download/v1.0.0/" + PackageName;
        const string privateDownload = "https://github.com/FelixJI/private/releases/download/v1.0.0/" + PackageName;
        string digest = Sha256(package);
        var shared = new RecordingHandler(request =>
        {
            string host = request.RequestUri!.Host;
            if (host == "codeberg.org" && request.RequestUri.AbsolutePath.StartsWith("/api/v1/", StringComparison.Ordinal))
                return JsonResponse(CodebergRelease("v1.2.0", CodebergAssets(package, digest, CodebergPackage)));
            if (host == "codeberg.org")
            {
                return Bytes(request.RequestUri.AbsolutePath.EndsWith(".sha256", StringComparison.Ordinal)
                    ? Encoding.UTF8.GetBytes($"{digest} *{PackageName}\n")
                    : package);
            }
            if (host == "api.github.com") return JsonResponse(GitHubRelease(package.Length, digest, publicDownload));
            return Bytes(package);
        });
        var dedicated = new RecordingHandler(request =>
        {
            if (request.RequestUri!.AbsolutePath == "/repos/FelixJI/private/releases/latest")
                return JsonResponse(GitHubRelease(package.Length, digest, privateDownload, assets: PrivateAsset(package, digest, privateDownload)));
            return Bytes(package);
        });
        using var sharedHttp = new HttpClient(shared);
        using var dedicatedHttp = new HttpClient(dedicated);
        int preferenceReads = 0;
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(
                root,
                () => { preferenceReads++; return AppPreferences.Default; },
                sharedHttp,
                findPrivateGrant: Authorized("FelixJI/private").Find,
                privateHttpClient: dedicatedHttp);

            using (DownloadedPluginPackage privateLease = await source.DownloadAsync("FelixJI/private", CancellationToken.None))
            {
                Assert.AreEqual(digest, privateLease.Sha256);
            }
            Assert.AreEqual(2, dedicated.Requests.Count, "metadata and the asset API");
            Assert.IsTrue(dedicated.Requests.All(request => request.RequestUri.Host == "api.github.com"));
            Assert.AreEqual(0, shared.Requests.Count, "nothing about the authorized repository touches the shared transport");

            using (DownloadedPluginPackage publicLease = await source.DownloadAsync("FelixJI/public", CancellationToken.None))
            {
                Assert.AreEqual(digest, publicLease.Sha256);
            }
            CollectionAssert.AreEqual(
                new[] { "https://api.github.com/repos/FelixJI/public/releases/latest", publicDownload },
                shared.Requests.Select(request => request.RequestUri.AbsoluteUri).ToArray());
            Assert.IsTrue(shared.Requests.All(request => request.Authorization is null));
            Assert.AreEqual(2, dedicated.Requests.Count, "the private transport is untouched by public repositories");

            using (DownloadedPluginPackage codebergLease = await source.DownloadAsync(
                "https://codeberg.org/felix/plugins/releases/tag/v1.2.0", CancellationToken.None))
            {
                Assert.AreEqual(digest, codebergLease.Sha256);
            }
            Assert.AreEqual(5, shared.Requests.Count, "public metadata + package, then Codeberg metadata + .sha256 + package");
            Assert.AreEqual(2, dedicated.Requests.Count);
            Assert.AreEqual(1, preferenceReads, "only the public GitHub download consults the channel preference");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public async Task RevokingTheGrantDuringMetadataStopsTheDownloadBeforeAnyAssetRequest()
    {
        byte[] package = Encoding.UTF8.GetBytes("private plugin package");
        string digest = Sha256(package);
        var authorizations = Authorized("FelixJI/repo");
        var handler = new RecordingHandler(request =>
        {
            if (request.RequestUri!.AbsolutePath.EndsWith("/releases/latest", StringComparison.Ordinal))
            {
                // The authorization is revoked while the metadata body is read.
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new RevokingContent(
                        GitHubRelease(package.Length, digest, RepoDownload, assets: PrivateAsset(package, digest)),
                        () => Assert.IsTrue(authorizations.Revoke("FelixJI", "repo"))),
                };
            }
            throw new InvalidOperationException("the retired token must not reach " + request.RequestUri);
        });
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(
                root, () => AppPreferences.Default, http, findPrivateGrant: authorizations.Find);

            GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(
                () => source.DownloadAsync("FelixJI/repo", CancellationToken.None));

            Assert.AreEqual("PLUGIN_GITHUB_PRIVATE_AUTHORIZATION_REVOKED", exception.Code);
            Assert.AreEqual(1, handler.Requests.Count, "metadata only: no asset request carries the retired token");
            Assert.AreEqual(0, Directory.GetFiles(root).Length);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public async Task RevokingOneRepositoryCancelsItsInFlightDownloadWithoutTouchingOtherRepositories()
    {
        byte[] package = Encoding.UTF8.GetBytes("private plugin package");
        string digest = Sha256(package);
        var authorizations = Authorized("FelixJI/repo", "FelixJI/other");
        GitHubPrivateReleaseGrant otherGrant = authorizations.Find("FelixJI", "other")!;
        var cdnReached = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var handler = new AsyncRecordingHandler(async (request, cancellationToken) =>
        {
            string path = request.RequestUri!.AbsolutePath;
            if (path.EndsWith("/releases/latest", StringComparison.Ordinal))
            {
                // Metadata names the requested repository so the public channel
                // (after Clear) accepts its browser_download_url too.
                string[] segments = path.Split('/', StringSplitOptions.RemoveEmptyEntries);
                string download = $"https://github.com/{segments[1]}/{segments[2]}/releases/download/v1.0.0/{PackageName}";
                return JsonResponse(GitHubRelease(package.Length, digest, download, assets: PrivateAsset(package, digest, download)));
            }
            if (path == "/repos/FelixJI/repo/releases/assets/4242") return Redirect(SignedCdn);
            if (request.RequestUri.Host == "release-assets.githubusercontent.com")
            {
                cdnReached.TrySetResult(true);
                await Task.Delay(Timeout.Infinite, cancellationToken); // hangs until the grant is revoked
            }
            return Bytes(package);
        });
        using var http = new HttpClient(handler);
        int preferenceReads = 0;
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(
                root,
                () => { preferenceReads++; return AppPreferences.Default; },
                http,
                findPrivateGrant: authorizations.Find);

            Task<DownloadedPluginPackage> repoDownload = source.DownloadAsync("FelixJI/repo", CancellationToken.None);
            await cdnReached.Task; // the signed CDN request is in flight under the grant
            Assert.IsTrue(authorizations.Revoke("felixji", "REPO"));

            GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(() => repoDownload);
            Assert.AreEqual("PLUGIN_GITHUB_PRIVATE_AUTHORIZATION_REVOKED", exception.Code);
            Assert.AreEqual(0, Directory.GetFiles(root).Length, "the cancelled download's temporary file is removed");
            Assert.IsFalse(otherGrant.Lifetime.IsCancellationRequested, "another repository's grant is untouched");

            using (DownloadedPluginPackage otherLease = await source.DownloadAsync("FelixJI/other", CancellationToken.None))
            {
                Assert.AreEqual(digest, otherLease.Sha256);
            }
            Assert.AreEqual("Bearer " + PrivateToken, handler.Requests[^2].Authorization, "the other repository keeps its own token");
            Assert.AreEqual("Bearer " + PrivateToken, handler.Requests[^1].Authorization);
            Assert.AreEqual(0, preferenceReads, "no persistent preference is consulted");

            authorizations.Clear();
            Assert.IsTrue(otherGrant.Lifetime.IsCancellationRequested, "clearing cancels the remaining lifetimes");
            using (DownloadedPluginPackage publicLease = await source.DownloadAsync("FelixJI/other", CancellationToken.None))
            {
                Assert.AreEqual(digest, publicLease.Sha256);
            }
            Assert.IsTrue(
                handler.Requests.Skip(5).All(request => request.Authorization is null),
                "without a grant the repository is back on the public channel with no token");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public async Task ReplacingTheGrantCancelsTheDownloadHoldingThePreviousToken()
    {
        byte[] package = Encoding.UTF8.GetBytes("private plugin package");
        string digest = Sha256(package);
        const string replacement = "ghp_REPLACEMENTREPLACEMENTREPLACEMENTREPLACEMENT";
        var authorizations = Authorized("FelixJI/repo");
        var cdnReached = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        bool hang = true;
        var handler = new AsyncRecordingHandler(async (request, cancellationToken) =>
        {
            string path = request.RequestUri!.AbsolutePath;
            if (path.EndsWith("/releases/latest", StringComparison.Ordinal))
                return JsonResponse(GitHubRelease(package.Length, digest, RepoDownload, assets: PrivateAsset(package, digest)));
            if (path == "/repos/FelixJI/repo/releases/assets/4242") return Redirect(SignedCdn);
            if (hang)
            {
                cdnReached.TrySetResult(true);
                await Task.Delay(Timeout.Infinite, cancellationToken);
            }
            return Bytes(package);
        });
        using var http = new HttpClient(handler);
        string root = NewRoot();
        try
        {
            using var source = new GitHubPluginPackageSource(
                root, () => AppPreferences.Default, http, findPrivateGrant: authorizations.Find);

            Task<DownloadedPluginPackage> first = source.DownloadAsync("FelixJI/repo", CancellationToken.None);
            await cdnReached.Task;
            authorizations.Grant("FelixJI", "repo", replacement);
            GitHubPluginSourceException exception = await Assert.ThrowsExactlyAsync<GitHubPluginSourceException>(() => first);
            Assert.AreEqual("PLUGIN_GITHUB_PRIVATE_AUTHORIZATION_REVOKED", exception.Code);
            Assert.AreEqual(0, Directory.GetFiles(root).Length);

            hang = false;
            using (DownloadedPluginPackage second = await source.DownloadAsync("FelixJI/repo", CancellationToken.None))
            {
                Assert.AreEqual(digest, second.Sha256);
            }
            Assert.AreSequenceEqual(
                new[] { "Bearer " + PrivateToken, "Bearer " + PrivateToken, null },
                handler.Requests.Take(3).Select(request => request.Authorization).ToArray());
            Assert.IsTrue(
                handler.Requests.Skip(3).Where(request => request.RequestUri.Host == "api.github.com")
                    .All(request => request.Authorization == "Bearer " + replacement),
                "the retry only ever carries the replacement token");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    private static HttpResponseMessage JsonResponse(string json) => new(HttpStatusCode.OK)
    {
        Content = new StringContent(json, Encoding.UTF8, "application/json"),
    };

    private static HttpResponseMessage Bytes(byte[] bytes) => new(HttpStatusCode.OK)
    {
        Content = new ByteArrayContent(bytes),
    };

    /// <summary>Forgejo release assets carry no digest; the API returns no digest field at all.</summary>
    private static string CodebergAssets(byte[] package, string digest, string packageUrl)
    {
        byte[] sidecar = Encoding.UTF8.GetBytes($"{digest}  {PackageName}\n");
        return Asset(PackageName, package.Length, packageUrl)
            + "," + Asset(PackageName + ".sha256", sidecar.Length, packageUrl + ".sha256");
    }

    private static string Asset(
        string name,
        long size,
        string url,
        string? state = null,
        string? digest = null,
        long? id = null)
    {
        string stateJson = state is null ? "" : ",\"state\":\"" + state + "\"";
        string digestJson = digest is null ? "" : ",\"digest\":\"" + digest + "\"";
        string idJson = id is null ? "" : ",\"id\":" + id.Value.ToString(System.Globalization.CultureInfo.InvariantCulture);
        return $$"""
            {"name":"{{name}}","size":{{size}}{{stateJson}}{{digestJson}}{{idJson}},"browser_download_url":"{{url}}"}
            """;
    }

    private static string GitHubRelease(
        long size,
        string digest,
        string downloadUrl,
        string tag = "v1.0.0",
        bool draft = false,
        string? assets = null) => $$"""
        {
          "tag_name": "{{tag}}",
          "draft": {{(draft ? "true" : "false")}},
          "prerelease": false,
          "published_at": "2026-08-10T00:00:00Z",
          "assets": [{{(assets ?? Asset(PackageName, size, downloadUrl, "uploaded", "sha256:" + digest))}}]
        }
        """;

    private static string CodebergRelease(string tag, string assets) => $$"""
        {
          "tag_name": "{{tag}}",
          "draft": false,
          "prerelease": false,
          "published_at": "2026-05-01T10:00:00Z",
          "assets": [{{assets}}]
        }
        """;

    private static string NewRoot()
    {
        string root = Path.Combine(Path.GetTempPath(), $"vibetable-github-plugin-{Guid.NewGuid():N}");
        Directory.CreateDirectory(root);
        return root;
    }

    private sealed record SentRequest(Uri RequestUri, string? Accept, string? ApiVersion, string? Authorization);

    private static SentRequest Record(HttpRequestMessage request) => new(
        request.RequestUri!,
        request.Headers.Accept.Any() ? string.Join(", ", request.Headers.Accept.Select(media => media.MediaType)) : null,
        request.Headers.TryGetValues("X-GitHub-Api-Version", out var values) ? values.Single() : null,
        request.Headers.Authorization?.ToString());

    private sealed class RecordingHandler(
        Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
    {
        public List<SentRequest> Requests { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
        {
            Requests.Add(Record(request));
            return Task.FromResult(respond(request));
        }
    }

    private sealed class AsyncRecordingHandler(
        Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> respond) : HttpMessageHandler
    {
        public List<SentRequest> Requests { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
        {
            Requests.Add(Record(request));
            return await respond(request, cancellationToken);
        }
    }

    /// <summary>A metadata body whose read revokes the grant halfway through,
    /// so the download has metadata in hand when its authorization disappears.</summary>
    private sealed class RevokingContent : HttpContent
    {
        private readonly string _json;
        private readonly Action _revoke;

        public RevokingContent(string json, Action revoke)
        {
            _json = json;
            _revoke = revoke;
            Headers.ContentType = new MediaTypeHeaderValue("application/json");
        }

        // The base 3-parameter overload delegates here.
        protected override async Task SerializeToStreamAsync(Stream stream, TransportContext? context)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(_json);
            int split = bytes.Length / 2;
            await stream.WriteAsync(bytes.AsMemory(0, split));
            _revoke();
            await stream.WriteAsync(bytes.AsMemory(split));
        }

        protected override bool TryComputeLength(out long length)
        {
            length = Encoding.UTF8.GetByteCount(_json);
            return true;
        }
    }
}
