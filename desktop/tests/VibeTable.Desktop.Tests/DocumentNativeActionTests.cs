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
    public async Task OpenWithUsesTheOpenGrantAndTheResolvedFile()
    {
        using var fixture = new ActionFixture();
        var result = await fixture.DispatchAsync("open", fixture.Grant("open"), "chooseApplication");
        Assert.AreEqual("document.actionCompleted", result.Type);
        CollectionAssert.AreEqual(new[] { ("openWith", fixture.Path) }, fixture.Calls);
    }

    [TestMethod]
    public async Task InlinePreviewReadsOnlyTheExcerptAndDoesNotOpenANativeWindow()
    {
        using var fixture = new ActionFixture();
        File.WriteAllText(fixture.Path, new string('a', 20000));
        string handle = fixture.Grant("inlinePreview");
        var result = await fixture.DispatchAsync("preview", handle, "inline");
        Assert.AreEqual("document.actionCompleted", result.Type);
        var preview = JsonSerializer.SerializeToElement(result.Payload).GetProperty("preview");
        Assert.AreEqual("text", preview.GetProperty("kind").GetString());
        Assert.HasCount(16384, preview.GetProperty("text").GetString()!);
        Assert.IsTrue(preview.GetProperty("truncated").GetBoolean());
        Assert.IsEmpty(fixture.Calls);
        var denied = await fixture.DispatchAsync("preview", fixture.Grant("open"), "text");
        Assert.AreEqual("DOCUMENT_CAPABILITY_DENIED", ErrorCode(denied));
    }

    [TestMethod]
    public async Task SpreadsheetSelectionShowsStoredCellTextWithoutStartingTheSystemPreview()
    {
        using var fixture = new ActionFixture("sample.xlsx");
        using (var stream = File.Create(fixture.Path))
        using (var archive = new System.IO.Compression.ZipArchive(stream, System.IO.Compression.ZipArchiveMode.Create))
        using (var xml = new StreamWriter(archive.CreateEntry("xl/worksheets/sheet1.xml").Open()))
            xml.Write("""<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row><c t="inlineStr"><is><t>预算总额</t></is></c><c><v>1250</v></c></row></sheetData></worksheet>""");
        var result = await fixture.DispatchAsync("preview", fixture.Grant("inlinePreview"), "inline");
        Assert.AreEqual("document.actionCompleted", result.Type);
        var preview = JsonSerializer.SerializeToElement(result.Payload).GetProperty("preview");
        Assert.AreEqual("text", preview.GetProperty("kind").GetString());
        StringAssert.Contains(preview.GetProperty("text").GetString(), "预算总额");
        StringAssert.Contains(preview.GetProperty("text").GetString(), "1250");
        Assert.IsEmpty(fixture.Calls);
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

        internal ActionFixture(string fileName = "local.txt")
        {
            string files = Directory.CreateDirectory(System.IO.Path.Combine(_root, "files")).FullName;
            Path = System.IO.Path.Combine(files, fileName);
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
            _capabilities.Issue(_workspace, 1, Guid.NewGuid(), System.IO.Path.GetFileName(Path), null, [action]);

        internal async Task<FakeWebReplySink.Reply> DispatchAsync(string action, string handle, string? mode = null)
        {
            string id = Guid.NewGuid().ToString();
            // The bridge omits mode for the default action; an explicit null is not a valid open mode.
            JsonElement payload = mode is null
                ? JsonSerializer.SerializeToElement(new { entryHandle = handle })
                : JsonSerializer.SerializeToElement(new { entryHandle = handle, mode });
            await Controller.DispatchAsync(new RoutedWebRequest($"document.{action}Requested", id, payload, "{}"));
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
        public void OpenWith(string fullPath) => Calls.Add(("openWith", fullPath));
        public void Reveal(string fullPath) => Calls.Add(("reveal", fullPath));
        public void Show(string fullPath) => Calls.Add(("preview", fullPath));
        public bool CanPreview(string fullPath) => true;
        public void Dispose() { }
    }
}
