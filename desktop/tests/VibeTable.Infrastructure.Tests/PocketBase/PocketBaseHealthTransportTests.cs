using System.IO;
using System.Net;
using System.Net.Http;
using VibeTable.Infrastructure.PocketBase;

namespace VibeTable.Infrastructure.Tests.PocketBase;

[TestClass]
public sealed class PocketBaseHealthTransportTests
{
    private static readonly Uri HealthUri = new("http://localhost/health");
    private const string TestSession = "test-session";

    [TestMethod]
    public async Task HealthReadProjectsTheSidecarBuildAndStorageStatus()
    {
        const string body = """
            {"status":"ok","pocketBase":"ok","schemaReady":true,"storageWritable":true,
             "build":{"contractVersion":"2.0","pocketBaseVersion":"0.35","schemaVersion":"2","migrationHash":"m1"}}
            """;
        using var probe = CreateProbe(HttpMethod.Get, HealthUri, HttpStatusCode.OK, body);

        var health = await probe.GetHealthAsync(HealthUri, TestSession, CancellationToken.None);

        Assert.IsNotNull(health);
        Assert.AreEqual("ok", health.Status);
        Assert.AreEqual("ok", health.PocketBase);
        Assert.IsTrue(health.SchemaReady);
        Assert.IsTrue(health.StorageWritable);
        Assert.AreEqual(new PocketBaseBuildIdentity("2.0", "0.35", "2", "m1"), health.Build);
    }

    [TestMethod]
    public async Task UnavailableAndMalformedHealthHaveDistinctOutcomes()
    {
        using var unavailable = CreateProbe(HttpMethod.Get, HealthUri, HttpStatusCode.ServiceUnavailable, "");
        Assert.IsNull(await unavailable.GetHealthAsync(HealthUri, TestSession, CancellationToken.None));

        foreach (string body in new[] { "null", "not JSON" })
        {
            using var invalid = CreateProbe(HttpMethod.Get, HealthUri, HttpStatusCode.OK, body);
            await Assert.ThrowsExactlyAsync<InvalidDataException>(() =>
                invalid.GetHealthAsync(HealthUri, TestSession, CancellationToken.None));
        }
    }

    [TestMethod]
    [DataRow(HttpStatusCode.Accepted, true)]
    [DataRow(HttpStatusCode.OK, false)]
    public async Task ShutdownRequiresAnExplicitAcceptance(HttpStatusCode status, bool accepted)
    {
        var endpoint = new Uri("http://localhost/shutdown");
        using var probe = CreateProbe(HttpMethod.Post, endpoint, status, "");
        Assert.AreEqual(accepted, await probe.RequestShutdownAsync(endpoint, TestSession, CancellationToken.None));
    }

    private static HttpPocketBaseHealthProbe CreateProbe(HttpMethod method, Uri uri, HttpStatusCode status, string body)
        => new(new HttpClient(new Handler(request =>
        {
            Assert.AreEqual(method, request.Method);
            Assert.AreEqual(uri, request.RequestUri);
            Assert.AreEqual(TestSession, request.Headers.GetValues("X-VibeTable-Session").Single());
            return new HttpResponseMessage(status) { Content = new StringContent(body) };
        })));

    private sealed class Handler(Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
            => Task.FromResult(respond(request));
    }
}
