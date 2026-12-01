using System.Text.Json;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class DocumentNativeActionTests
{
    [TestMethod]
    [DataRow("open")]
    [DataRow("reveal")]
    [DataRow("preview")]
    public async Task ActionUsesResolvedLocalFileAndRejectsRetiredHandle(string action)
    {
        using var fixture = new ActionFixture();
        var handle = fixture.Grant(action);

        var completed = await fixture.DispatchAsync(action, handle);
        Assert.AreEqual("document.actionCompleted", completed.Type);
        var payload = JsonSerializer.SerializeToElement(completed.Payload);
        Assert.AreEqual(handle, payload.GetProperty("entryHandle").GetString());
        Assert.AreEqual(action, payload.GetProperty("action").GetString());
        CollectionAssert.AreEqual(new[] { (action, fixture.Path) }, fixture.Calls);

        fixture.Controller.RotateCapabilityEpoch();
        var retired = await fixture.DispatchAsync(action, handle);
        Assert.AreEqual("DOCUMENT_HANDLE_INVALID", ErrorCode(retired));
        Assert.HasCount(1, fixture.Calls);
    }

    [TestMethod]
    public async Task MissingFileAndInsufficientCapabilityDoNotReachNativeShell()
    {
        using var fixture = new ActionFixture();
        var handle = fixture.Grant("open");
        var denied = await fixture.DispatchAsync("preview", handle);
        Assert.AreEqual("DOCUMENT_CAPABILITY_DENIED", ErrorCode(denied));

        File.Delete(fixture.Path);
        var missing = await fixture.DispatchAsync("open", handle);
        Assert.AreEqual("DOCUMENT_MISSING", ErrorCode(missing));
        Assert.IsEmpty(fixture.Calls);
    }

    private static string? ErrorCode(FakeWebReplySink.Reply reply)
    {
        Assert.AreEqual("operation.failed", reply.Type);
        return JsonSerializer.SerializeToElement(reply.Payload).GetProperty("code").GetString();
    }

    private sealed class ActionFixture : IDisposable
    {
        private readonly RecordingShell _shell = new();
        private readonly string _root = System.IO.Path.Combine(System.IO.Path.GetTempPath(),
            "vibetable-native-doc-" + Guid.NewGuid().ToString("N"));
        private readonly Guid _workspace = Guid.NewGuid();
        private readonly DocumentCapabilityStore _capabilities = new();
        private readonly FakeWebReplySink _sink = new();
        private readonly HttpClientHandler _transport = new();
        private readonly WorkspaceV2HttpGateway _gateway;
        private readonly WorkspaceDocumentOsAdapter _adapter;

        internal ActionFixture()
        {
            string files = Directory.CreateDirectory(System.IO.Path.Combine(_root, "files")).FullName;
            Path = System.IO.Path.Combine(files, "local.txt");
            File.WriteAllText(Path, "test file");
            _gateway = new WorkspaceV2HttpGateway(
                () => throw new AssertFailedException("Native file action should use its existing handle."),
                _transport);
            var binding = new WorkspaceDocumentBinding(_workspace, 1, true, _root, _gateway, []);
            _adapter = new WorkspaceDocumentOsAdapter(() => binding, _capabilities, _shell, _shell,
                new WindowsLocalDocumentFilePicker());
            Controller = new DocumentBrowseRequestController(_sink);
            Controller.SetWorkspace(_adapter);
        }

        internal string Path { get; }
        internal List<(string Action, string Path)> Calls => _shell.Calls;
        internal DocumentBrowseRequestController Controller { get; }
        internal string Grant(string action) =>
            _capabilities.Issue(_workspace, 1, Guid.NewGuid(), "local.txt", null, [action]);

        internal async Task<FakeWebReplySink.Reply> DispatchAsync(string action, string handle)
        {
            string id = Guid.NewGuid().ToString();
            await Controller.DispatchAsync(new RoutedWebRequest($"document.{action}Requested",
                id, JsonSerializer.SerializeToElement(new { entryHandle = handle }), "{}"));
            return _sink.Replies.Single(reply => reply.RequestId == id);
        }

        public void Dispose()
        {
            _adapter.Dispose();
            _gateway.Dispose();
            _transport.Dispose();
            Directory.Delete(_root, recursive: true);
        }
    }

    private sealed class RecordingShell : ILocalDocumentActions, ILocalDocumentPreview
    {
        internal List<(string Action, string Path)> Calls { get; } = [];
        public void Open(string fullPath) => Calls.Add(("open", fullPath));
        public void Reveal(string fullPath) => Calls.Add(("reveal", fullPath));
        public void Show(string fullPath) => Calls.Add(("preview", fullPath));
        public bool CanPreview(string fullPath) => true;
        public void Dispose() { }
    }
}
