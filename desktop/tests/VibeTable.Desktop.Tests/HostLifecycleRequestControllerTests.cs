using System.Text.Json;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class HostLifecycleRequestControllerTests
{
    [TestMethod]
    [DataRow("null")]
    [DataRow("[]")]
    [DataRow("{\"phase\":\"future\"}")]
    [DataRow("{\"phase\":1}")]
    [DataRow("{\"phase\":\"business\",\"extra\":true}")]
    [DataRow("{\"phase\":\"shell\",\"phase\":\"business\"}")]
    public void InvalidReadyPhaseCannotEnableAnyHostLifecycleAction(string payload)
    {
        var reply = new FakeWebReplySink();
        var host = new FakeHost();
        var controller = new HostLifecycleRequestController(reply, host);
        controller.Dispatch(Request("app.ready", JsonSerializer.Deserialize<JsonElement>(payload)));
        Assert.AreEqual(0, host.ReadyCalls);
        Assert.AreEqual("APP_READY_BAD_PAYLOAD", JsonSerializer.SerializeToElement(
            reply.Replies.Single().Payload).GetProperty("code").GetString());
    }

    [TestMethod]
    public void UnavailableAdminCanBeDiagnosedBeforeRetryingStartup()
    {
        var sink = new FakeWebReplySink();
        var calls = new List<string>();
        bool adminAvailable = false;
        var host = new HostLifecycleActions(_ => { }, () => calls.Add("exit"),
            () => { calls.Add("retry"); adminAvailable = true; },
            () => { calls.Add("admin"); return adminAvailable; },
            request =>
            {
                calls.Add("diagnostics");
                sink.PostResponse("diagnostics.result", request.RequestId, new { status = "offline" });
                return Task.CompletedTask;
            });
        var controller = new HostLifecycleRequestController(sink, host);
        var empty = JsonSerializer.SerializeToElement(new { });
        foreach (var type in new[] { "admin.openRequested", "diagnostics.get", "host.startupRetryRequested", "admin.openRequested" })
        {
            Assert.IsTrue(HostLifecycleRequestController.Handles(type));
            controller.Dispatch(new RoutedWebRequest(type, type, empty, ""));
        }
        CollectionAssert.AreEqual(new[] { "admin", "diagnostics", "retry", "admin" }, calls);
        Assert.HasCount(2, sink.Replies);
        var failure = sink.Replies.First();
        Assert.AreEqual("admin.openRequested", failure.RequestId);
        Assert.AreEqual("ADMIN_UNAVAILABLE", JsonSerializer.SerializeToElement(failure.Payload).GetProperty("code").GetString());
        Assert.AreEqual("diagnostics.get", sink.Replies.Last().RequestId);
    }

    [TestMethod]
    public void DiagnosticsPayloadValidationStaysInsideHostController()
    {
        var reply = new FakeWebReplySink();
        var host = new FakeHost();
        var controller = new HostLifecycleRequestController(reply, host);

        controller.Dispatch(Request(
            "diagnostics.get",
            JsonSerializer.SerializeToElement(new { unexpected = true })));

        Assert.AreEqual(0, host.DiagnosticsCalls);
        Assert.AreEqual("operation.failed", reply.Replies.Single().Type);
        Assert.AreEqual(
            "DIAGNOSTICS_BAD_PAYLOAD",
            JsonSerializer.SerializeToElement(reply.Replies.Single().Payload)
                .GetProperty("code")
                .GetString());
    }

    [TestMethod]
    public void LifecycleRoutesInvokeOnlyTheirOwnedAction()
    {
        var host = new FakeHost();
        var controller = new HostLifecycleRequestController(
            new FakeWebReplySink(),
            host);

        controller.Dispatch(Request("app.ready", JsonSerializer.SerializeToElement(new { })));
        controller.Dispatch(Request(
            "host.startupRetryRequested",
            JsonSerializer.SerializeToElement(new { })));
        controller.Dispatch(Request(
            "host.startupCancelRequested",
            JsonSerializer.SerializeToElement(new { })));

        Assert.AreEqual(1, host.ReadyCalls);
        Assert.AreEqual(1, host.RetryCalls);
        Assert.AreEqual(1, host.ExitCalls);
    }

    private static RoutedWebRequest Request(string type, JsonElement payload) =>
        new(type, "request-1", payload, string.Empty);

    private sealed class FakeHost : IHostLifecycleActions
    {
        public int ReadyCalls { get; private set; }
        public int ExitCalls { get; private set; }
        public int RetryCalls { get; private set; }
        public int DiagnosticsCalls { get; private set; }

        public void RendererReady(RendererReadyPhase phase) => ReadyCalls++;
        public void RequestExit() => ExitCalls++;
        public void RetryStartup() => RetryCalls++;
        public bool OpenAdmin() => false;
        public Task BuildDiagnosticsAsync(RoutedWebRequest request)
        {
            DiagnosticsCalls++;
            return Task.CompletedTask;
        }
    }
}
