using System.Net;
using System.Net.Sockets;
using System.Net.Security;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using VibeTable.Contracts;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

public sealed partial class PluginSurfaceApiTests
{
    private sealed class ServiceFixture : IDisposable
    {
        private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("vibetable-synthetic-service-");
        internal Fixture Frame { get; }
        internal TcpListener Server { get; } = new(IPAddress.Loopback, 0);
        internal string Origin => "http://127.0.0.1:" + ((IPEndPoint)Server.LocalEndpoint).Port;
        internal string? ServiceId { get; private set; }

        internal ServiceFixture(string phase = PluginSurfacePhases.Foreground)
        {
            Server.Start();
            Frame = new Fixture(serviceVault: new(_root.FullName, (_, _, _, _) => Task.FromResult(true)), phase: phase);
        }

        internal Task<JsonElement> Call(string method, object args) => Frame.Call(method, JsonSerializer.Serialize(args));
        internal async Task Configure()
        {
            ServiceId = (await Call("services.configure", new { name = "local", origin = Origin }))
                .GetProperty("result").GetProperty("serviceId").GetString();
        }
        internal Task<JsonElement> Open(object? headers = null, int timeoutMs = 30_000) =>
            Call("network.open", new { serviceId = ServiceId, url = Origin + "/resource?a=1", method = "POST", headers = headers ?? new { }, timeoutMs });

        internal async Task<string> OpenId(object? headers = null, int timeoutMs = 30_000) =>
            (await Open(headers, timeoutMs)).GetProperty("result").GetProperty("requestId").GetString()!;

        public void Dispose()
        {
            Frame.Dispose();
            Server.Stop();
            _root.Delete(true);
        }
    }

    [TestMethod]
    [DataRow(307)]
    [DataRow(503)]
    public async Task NetworkServiceStreamsTheOriginalResponseAndKeepsPrivateRpcSeparate(int status)
    {
        using var f = new ServiceFixture();
        await f.Configure();
        const string fakeValue = "synthetic-test-value";
        string secretRef = (await f.Call("secrets.set", new { serviceId = f.ServiceId, name = "test", value = fakeValue }))
            .GetProperty("result").GetProperty("secretRef").GetString()!;
        string requestId = await f.OpenId(new Dictionary<string, object>
        {
            ["Authorization"] = new { secretRef, prefix = "Bearer " }, ["X-Test-Token"] = new { secretRef },
        });
        var receipt = await f.Call("network.write", new { requestId, data = Convert.ToBase64String("payload"u8) });
        Assert.IsTrue(receipt.GetProperty("result").GetProperty("accepted").GetBoolean());

        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(8));
        var sending = f.Call("network.send", new { requestId });
        using var peer = await f.Server.AcceptTcpClientAsync(deadline.Token);
        var stream = peer.GetStream();
        using var reader = new StreamReader(stream, Encoding.ASCII, leaveOpen: true);
        Assert.AreEqual("POST /resource?a=1 HTTP/1.1", await reader.ReadLineAsync(deadline.Token));
        var lines = new List<string>();
        while (await reader.ReadLineAsync(deadline.Token) is { Length: > 0 } line) lines.Add(line);
        Assert.IsTrue(lines.Any(h => h == "Authorization: Bearer " + fakeValue));
        Assert.IsFalse(lines.Any(h => h.Contains("VibeTable", StringComparison.OrdinalIgnoreCase) ||
            h.StartsWith("Cookie:", StringComparison.OrdinalIgnoreCase) || h.Contains("private-test-secret")));
        char[] body = new char[7];
        await reader.ReadBlockAsync(body, deadline.Token);
        Assert.AreEqual("payload", new string(body));
        await stream.WriteAsync(Encoding.ASCII.GetBytes($"HTTP/1.1 {status} Service\r\nLocation: {f.Origin}/other\r\n" +
            "Authorization: synthetic\r\nX-Test-Token: synthetic\r\nProxy-Authorization: synthetic\r\n" +
            "Set-Cookie: synthetic=yes\r\nConnection: X-Internal\r\nX-Internal: 1\r\nContent-Length: 5\r\n\r\n"), deadline.Token);
        var result = (await sending.WaitAsync(deadline.Token)).GetProperty("result");
        Assert.AreEqual(status, result.GetProperty("status").GetInt32());
        var headers = result.GetProperty("headers");
        foreach (string withheld in new[] { "Set-Cookie", "Authorization", "Proxy-Authorization", "X-Test-Token" })
            Assert.IsFalse(headers.TryGetProperty(withheld, out _));
        Assert.IsFalse(headers.TryGetProperty("X-Internal", out _));
        Assert.AreEqual(f.Origin + "/other", headers.GetProperty("Location").GetString());
        var reading = f.Call("network.read", new { requestId });
        Assert.IsFalse(reading.IsCompleted);
        await stream.WriteAsync("first"u8.ToArray(), deadline.Token);
        var reply = (await reading.WaitAsync(deadline.Token)).GetProperty("result");
        Assert.AreEqual("first", Encoding.ASCII.GetString(reply.GetProperty("data").GetBytesFromBase64()));
        Assert.IsFalse(reply.GetProperty("done").GetBoolean());
        Assert.IsTrue((await f.Call("network.read", new { requestId })).GetProperty("result").GetProperty("done").GetBoolean());
        Assert.IsFalse(f.Server.Pending());
        Assert.IsFalse(f.Frame.Http.Calls.Any(call => call.GetRawText().Contains(fakeValue) || call.GetRawText().Contains(secretRef)));
    }

    [TestMethod]
    [DataRow("close", "plugin_cancel_requested")]
    [DataRow("retire", "plugin_session_stale")]
    [DataRow("timeout", "plugin_timeout")]
    public async Task NetworkServiceInterruptsWaitingForHeaders(string action, string expected)
    {
        using var f = new ServiceFixture();
        await f.Configure();
        string requestId = await f.OpenId(timeoutMs: action == "timeout" ? 1500 : 30_000);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(8));
        var send = f.Call("network.send", new { requestId });
        using var peer = await f.Server.AcceptTcpClientAsync(deadline.Token);
        Assert.AreEqual("plugin_concurrency_limit", Code(await f.Call("network.send", new { requestId })));
        if (action == "close")
            Assert.IsTrue((await f.Call("network.close", new { requestId })).GetProperty("result").GetProperty("closed").GetBoolean());
        if (action == "retire") f.Frame.RetireAfterReceipt();
        Assert.AreEqual(expected, Code(await send.WaitAsync(deadline.Token)));
        Assert.IsFalse(f.Server.Pending());
    }

    [TestMethod]
    public async Task NetworkServiceRejectsMixedOriginsPrivateHeadersAndExcessResources()
    {
        using var f = new ServiceFixture();
        await f.Configure();
        Assert.AreEqual("plugin_capability_invalid", Code(await f.Call("services.configure",
            new { name = "private", origin = "http://127.0.0.1:1" })));
        foreach (var url in new[] { f.Origin.Replace("127.0.0.1", "localhost"), f.Origin.Replace("//", "//user@"), f.Origin.Replace("//", "//@") })
            Assert.AreEqual("plugin_capability_invalid", Code(await f.Call("network.open", new { serviceId = f.ServiceId, url, method = "GET" })));
        foreach (string name in new[] { "Connection", "X-VibeTable-Session", "Proxy-Authorization", "Cookie", "Host", "Transfer-Encoding" })
            Assert.AreEqual("plugin_capability_invalid", Code(await f.Open(new Dictionary<string, string> { [name] = "fixture" })));
        string first = await f.OpenId(), second = await f.OpenId();
        Assert.AreEqual("plugin_concurrency_limit", Code(await f.Open()));
        var args = new { requestId = first, data = new byte[PluginServiceHttpExchange.ChunkBytes + 1] };
        Assert.AreEqual("plugin_message_too_large", Code(await f.Call("network.write", args)));
        string third = await f.OpenId();
        Assert.AreNotEqual(second, third);
        Assert.IsFalse(f.Server.Pending());

        using var prewarm = new ServiceFixture(PluginSurfacePhases.Background);
        Assert.AreEqual("plugin_surface_background", Code(await prewarm.Call("services.configure", new { name = "x", origin = prewarm.Origin })));
        Assert.AreEqual("plugin_surface_background", Code(await prewarm.Open()));
    }

    [TestMethod]
    public async Task NetworkServiceBoundsActiveHandlesAcrossSurfacesAndReclaimsOnRetire()
    {
        using var f = new ServiceFixture();
        await f.Configure();
        var frame = f.Frame;
        var surfaces = new List<PluginSurfaceSession> { frame.Surface };
        for (int i = 1; i < 5; i++)
        {
            var next = frame.Surfaces.Open(frame.Context.ProjectKey, frame.Surface.PluginId, frame.Surface.Revision, "ui/index.html");
            frame.Surfaces.BindIdentity(next.SurfaceToken, frame.Context, 1, "3.x", "1.0.0", "check", "read",
                "ui/index.html", installationId: frame.Surface.InstallationId);
            surfaces.Add(next);
        }
        async Task<JsonElement> Open(PluginSurfaceSession surface)
        {
            var args = JsonSerializer.Serialize(new { serviceId = f.ServiceId, url = f.Origin + "/read", method = "GET" });
            string raw = frame.Wire("network.open", args, surface.SurfaceToken);
            return JsonDocument.Parse(await frame.Api.HandleAsync(surface.SurfaceToken, surface.DocumentUri.AbsoluteUri, raw)).RootElement.Clone();
        }
        foreach (var surface in surfaces.Take(4))
            for (int i = 0; i < 2; i++) Assert.IsTrue((await Open(surface)).TryGetProperty("result", out _));
        Assert.AreEqual("plugin_concurrency_limit", Code(await Open(surfaces[4])));
        frame.Api.Retire(surfaces[2].SurfaceToken);
        Assert.IsTrue((await Open(surfaces[4])).TryGetProperty("result", out _));
    }

    [TestMethod]
    public async Task NetworkServiceRejectsStaleDeliveryAndReleasesOnlyItsOwningSurface()
    {
        using var f = new ServiceFixture();
        await f.Configure();
        string requestId = await f.OpenId();
        var frame = f.Frame;
        var other = frame.Surfaces.Open(frame.Context.ProjectKey, frame.Surface.PluginId, frame.Surface.Revision, "ui/index.html");
        frame.Surfaces.BindIdentity(other.SurfaceToken, frame.Context, 1, "3.x", "1.0.0", "check", "read",
            "ui/index.html", installationId: frame.Surface.InstallationId);
        async Task<JsonElement> Other(string method)
        {
            var raw = frame.Wire(method, JsonSerializer.Serialize(new { requestId }), other.SurfaceToken);
            return JsonDocument.Parse(await frame.Api.HandleAsync(other.SurfaceToken, other.DocumentUri.AbsoluteUri, raw)).RootElement.Clone();
        }
        Assert.AreEqual("plugin_session_stale", Code(await Other("network.send")));
        Assert.IsTrue((await Other("network.close")).GetProperty("result").GetProperty("closed").GetBoolean());
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(8));
        var sending = f.Call("network.send", new { requestId });
        using var peer = await f.Server.AcceptTcpClientAsync(deadline.Token);
        await peer.GetStream().WriteAsync("HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\nx"u8.ToArray(), deadline.Token);
        Assert.AreEqual(200, (await sending.WaitAsync(deadline.Token)).GetProperty("result").GetProperty("status").GetInt32());
        var endorsed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        int checks = 0;
        frame.Http.OnCall = async (call, _) =>
        {
            if (call.GetProperty("method").GetString() == "context.read" && ++checks == 2)
            {
                endorsed.SetResult();
                await resume.Task;
            }
        };
        var reading = f.Call("network.read", new { requestId });
        try
        {
            await endorsed.Task.WaitAsync(deadline.Token);
            await f.Call("network.close", new { requestId });
        }
        finally { resume.TrySetResult(); }
        Assert.AreEqual("plugin_cancel_requested", Code(await reading.WaitAsync(deadline.Token)));
    }

    [TestMethod]
    public async Task NetworkServiceEnforcesTotalUploadAndUnknownLengthDownloadBudgets()
    {
        using var f = new ServiceFixture();
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var exchange = new PluginServiceHttpExchange("open", "service", f.Origin, f.Origin + "/stream", "POST", default,
            30_000, new Uri("http://127.0.0.1:1"), "X-VibeTable-Session", System.Diagnostics.Stopwatch.GetTimestamp());
        var chunk = JsonSerializer.SerializeToElement(new byte[PluginServiceHttpExchange.ChunkBytes]);
        try
        {
            for (int n = 0; n < PluginServiceHttpExchange.UploadBytes; n += PluginServiceHttpExchange.ChunkBytes) exchange.Write(chunk);
            var excess = Assert.ThrowsExactly<PluginSurfacePolicyException>(() => exchange.Write(JsonSerializer.SerializeToElement(new byte[1])));
            Assert.AreEqual("plugin_message_too_large", excess.Code);
        }
        finally { exchange.Dispose(); }
        var download = new PluginServiceHttpExchange("open", "service", f.Origin, f.Origin + "/stream", "GET", default,
            30_000, new Uri("http://127.0.0.1:1"), "X-VibeTable-Session", System.Diagnostics.Stopwatch.GetTimestamp());
        try
        {
            var sending = download.SendAsync(_ => throw new AssertFailedException(), action => action(), deadline.Token);
            using var peer = await f.Server.AcceptTcpClientAsync(deadline.Token);
            var stream = peer.GetStream();
            await stream.WriteAsync("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n"u8.ToArray(), deadline.Token);
            await sending.WaitAsync(deadline.Token);
            async Task WriteOversizedBody()
            {
                byte[] block = new byte[PluginServiceHttpExchange.ChunkBytes];
                for (int sent = 0; sent < PluginServiceHttpExchange.DownloadBytes; sent += block.Length)
                    await stream.WriteAsync(block, deadline.Token);
                await stream.WriteAsync(new byte[1], deadline.Token);
            }
            var writing = WriteOversizedBody();
            int received = 0;
            var error = await Assert.ThrowsExactlyAsync<PluginSurfacePolicyException>(async () =>
            {
                while (true)
                {
                    var read = await download.ReadAsync(deadline.Token);
                    Assert.IsFalse(read.Done);
                    received += read.Data.Length;
                    Assert.IsTrue(received <= PluginServiceHttpExchange.DownloadBytes);
                }
            });
            await writing;
            Assert.IsTrue(received >= PluginServiceHttpExchange.DownloadBytes - PluginServiceHttpExchange.ChunkBytes);
            Assert.AreEqual("plugin_message_too_large", error.Code);
        }
        finally { download.Dispose(); }
    }

    [TestMethod]
    public async Task NetworkServiceRejectsUntrustedTlsWithoutSendingApplicationData()
    {
        using var f = new ServiceFixture();
        string origin = f.Origin.Replace("http:", "https:", StringComparison.Ordinal);
        string serviceId = (await f.Call("services.configure", new { name = "tls", origin }))
            .GetProperty("result").GetProperty("serviceId").GetString()!;
        string id = (await f.Call("network.open", new { serviceId, url = origin + "/fixture", method = "GET" }))
            .GetProperty("result").GetProperty("requestId").GetString()!;
        using var key = RSA.Create(2048);
        var request = new CertificateRequest("CN=synthetic-vibetable", key, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        var names = new SubjectAlternativeNameBuilder();
        names.AddIpAddress(IPAddress.Loopback);
        request.CertificateExtensions.Add(names.Build());
        using var signed = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddMinutes(-5), DateTimeOffset.UtcNow.AddHours(1));
        // Schannel acquires the short-lived server key through the PKCS#12 import. No trust store is changed.
        using var certificate = X509CertificateLoader.LoadPkcs12(signed.Export(X509ContentType.Pkcs12), null);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        // Prove the server can complete TLS with this exact certificate in a private trust context.
        var chain = new X509ChainPolicy { TrustMode = X509ChainTrustMode.CustomRootTrust, RevocationMode = X509RevocationMode.NoCheck };
        chain.CustomTrustStore.Add(certificate);
        var serverOptions = new SslServerAuthenticationOptions { ServerCertificate = certificate };
        using (var probe = new TcpClient())
        {
            await probe.ConnectAsync(IPAddress.Loopback, ((IPEndPoint)f.Server.LocalEndpoint).Port, deadline.Token);
            using var serverSocket = await f.Server.AcceptTcpClientAsync(deadline.Token);
            using var serverTls = new SslStream(serverSocket.GetStream());
            using var probeTls = new SslStream(probe.GetStream());
            await Task.WhenAll(serverTls.AuthenticateAsServerAsync(serverOptions, deadline.Token),
                probeTls.AuthenticateAsClientAsync(new SslClientAuthenticationOptions
                { TargetHost = "127.0.0.1", CertificateChainPolicy = chain }, deadline.Token));
        }
        var send = f.Call("network.send", new { requestId = id });
        using (var peer = await f.Server.AcceptTcpClientAsync(deadline.Token))
        using (var tls = new SslStream(peer.GetStream()))
        {
            try
            {
                await tls.AuthenticateAsServerAsync(serverOptions, deadline.Token);
                Assert.AreEqual(0, await tls.ReadAsync(new byte[1], deadline.Token));
            }
            catch (Exception e) when (e is IOException or AuthenticationException)
            {
                // The ordinary service transport sends a TLS alert or ends the connection without an HTTP request.
            }
        }
        Assert.AreEqual("plugin_request_failed", Code(await send.WaitAsync(deadline.Token)));
    }

    [TestMethod]
    public async Task NetworkServiceNeverReplaysAfterDisconnect()
    {
        using var f = new ServiceFixture();
        await f.Configure();
        string requestId = await f.OpenId();
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var sending = f.Call("network.send", new { requestId });
        using (var peer = await f.Server.AcceptTcpClientAsync(deadline.Token))
        {
            using var reader = new StreamReader(peer.GetStream());
            while (await reader.ReadLineAsync(deadline.Token) is { Length: > 0 }) { }
        }
        Assert.AreEqual("plugin_request_failed", Code(await sending.WaitAsync(deadline.Token)));
        Assert.IsFalse(f.Server.Pending());
    }
}
