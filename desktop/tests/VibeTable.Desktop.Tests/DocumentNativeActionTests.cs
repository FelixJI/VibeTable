using System.Text.Json;
using VibeTable.Contracts;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed partial class DocumentNativeActionTests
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
            xml.Write("""<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row><c t="inlineStr"><is><t>预算总额</t></is></c><c r="C1"><v>1250</v></c></row></sheetData></worksheet>""");
        var result = await fixture.DispatchAsync("preview", fixture.Grant("inlinePreview"), "inline");
        Assert.AreEqual("document.actionCompleted", result.Type);
        var preview = JsonSerializer.SerializeToElement(result.Payload).GetProperty("preview");
        Assert.AreEqual("workbook", preview.GetProperty("kind").GetString());
        var row = preview.GetProperty("blocks")[0].GetProperty("rows")[0];
        Assert.AreEqual("预算总额", row[1].GetString());
        Assert.AreEqual("", row[2].GetString());
        Assert.AreEqual("1250", row[3].GetString());
        Assert.IsEmpty(fixture.Calls);
    }

    [TestMethod]
    public async Task WorkbookPreviewUsesVisibleSheetNamesAndBoundsSparseColumns()
    {
        using var fixture = new ActionFixture("plan.xlsx");
        using (var stream = File.Create(fixture.Path))
        using (var archive = new System.IO.Compression.ZipArchive(stream, System.IO.Compression.ZipArchiveMode.Create))
        {
            void Part(string name, string content)
            {
                using var xml = new StreamWriter(archive.CreateEntry(name).Open());
                xml.Write(content);
            }
            Part("xl/workbook.xml", """
                <workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
                  <sheets><sheet name="隐藏" state="hidden" r:id="a"/><sheet name="报价" r:id="b"/></sheets>
                </workbook>
                """);
            Part("xl/_rels/workbook.xml.rels", """
                <Relationships>
                  <Relationship Id="a" Target="worksheets/sheet1.xml"/>
                  <Relationship Id="b" Target="/xl/worksheets/sheet2.xml"/>
                </Relationships>
                """);
            Part("xl/worksheets/sheet1.xml", "<worksheet/>");
            Part("xl/sharedStrings.xml", """
                <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>单价</t></si></sst>
                """);
            Part("xl/worksheets/sheet2.xml", """
                <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
                  <row r="7"><c r="A7" t="s"><v>0</v></c><c r="XFD7"><v>99</v></c></row>
                </sheetData></worksheet>
                """);
        }
        var result = await fixture.DispatchAsync("preview", fixture.Grant("inlinePreview"), "inline");
        var preview = JsonSerializer.SerializeToElement(result.Payload).GetProperty("preview");
        Assert.IsTrue(preview.GetProperty("truncated").GetBoolean());
        var sheets = preview.GetProperty("blocks");
        Assert.AreEqual(1, sheets.GetArrayLength());
        Assert.AreEqual("报价", sheets[0].GetProperty("name").GetString());
        var row = sheets[0].GetProperty("rows")[0];
        Assert.AreEqual(2, row.GetArrayLength());
        Assert.AreEqual("7", row[0].GetString());
        Assert.AreEqual("单价", row[1].GetString());
    }

    [TestMethod]
    public async Task EmbeddedPreviewRejectsInvalidBoundsAndSingleCapabilityGrants()
    {
        using var fixture = new ActionFixture("test.docx");
        Assert.AreEqual("BAD_PAYLOAD", ErrorCode(await fixture.PaneAsync(fixture.Grant("preview"), 1.5)));
        Assert.AreEqual("DOCUMENT_CAPABILITY_DENIED", ErrorCode(await fixture.PaneAsync(fixture.Grant("preview"), 1)));
        Assert.AreEqual("DOCUMENT_CAPABILITY_DENIED", ErrorCode(await fixture.PaneAsync(fixture.Grant("inlinePreview"), 1)));
        Assert.IsEmpty(fixture.Calls);
    }

    [TestMethod]
    public async Task WordPreviewPreservesHeadingAndTableCells()
    {
        using var fixture = new ActionFixture("sample.docx");
        using (var stream = File.Create(fixture.Path))
        using (var archive = new System.IO.Compression.ZipArchive(stream, System.IO.Compression.ZipArchiveMode.Create))
        using (var xml = new StreamWriter(archive.CreateEntry("word/document.xml").Open()))
            xml.Write("""
                <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
                  <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>预算</w:t></w:r></w:p>
                  <w:tbl><w:tr><w:tc><w:p><w:r><w:t>总额</w:t></w:r></w:p></w:tc>
                  <w:tc><w:p><w:r><w:t>1250</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
                </w:body></w:document>
                """);
        var result = await fixture.DispatchAsync("preview", fixture.Grant("inlinePreview"), "inline");
        var blocks = JsonSerializer.SerializeToElement(result.Payload).GetProperty("preview").GetProperty("blocks");
        Assert.AreEqual("heading", blocks[0].GetProperty("type").GetString());
        Assert.AreEqual("预算", blocks[0].GetProperty("text").GetString());
        Assert.AreEqual("1250", blocks[1].GetProperty("rows")[0][1].GetString());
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

    private sealed class PausedPaneOutput : TextReader
    {
        private bool _started;
        public TaskCompletionSource Granted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<string?> Ready { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public override Task<string?> ReadLineAsync()
        {
            if (!_started)
            {
                _started = true;
                return Task.FromResult<string?>("prepared");
            }
            Granted.TrySetResult();
            return Ready.Task;
        }
    }

    [TestMethod]
    [DataRow("close")]
    [DataRow("replace")]
    [DataRow("revoke")]
    public async Task QueuedDisplayPermissionCannotRevealRetiredFrame(string transition)
    {
        using var paused = new PausedPaneOutput();
        using var commands = new StringWriter();
        var reveals = new List<int>();
        var visible = new HashSet<int>();
        int count = 0;
        DocumentPreviewFrame Create()
        {
            int id = ++count;
            return new DocumentPreviewFrame(id, show =>
            {
                if (show) { reveals.Add(id); visible.Add(id); }
                else visible.Remove(id);
                return true;
            }, () => visible.Remove(id));
        }

        var pane = new DocumentPreviewPane(_ => Create(), new ShellPreviewHandlerResolver(_ => Guid.NewGuid().ToString()),
            async (_, token, connect) =>
            {
                using var replacement = new StringReader("prepared\nready\n");
                if (!await connect(count == 1 ? paused : replacement, commands)) return false;
                await Task.Delay(Timeout.Infinite, token);
                return true;
            });
        using var fixture = new ActionFixture("order.docx", pane);
        string handle = fixture.Grant("preview", "inlinePreview");
        var id = Guid.NewGuid();
        var pending = fixture.PaneAsync(handle, 1, id);
        await paused.Granted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.AreEqual("show" + Environment.NewLine, commands.ToString());
        Assert.IsEmpty(reveals);
        var replacementId = Guid.NewGuid();
        if (transition == "replace")
        {
            var next = await fixture.PaneAsync(handle, 1, replacementId).WaitAsync(TimeSpan.FromSeconds(5));
            Assert.IsTrue(JsonSerializer.SerializeToElement(next.Payload).GetProperty("shown").GetBoolean());
        }
        else if (transition == "close")
            Assert.AreEqual("document.actionCompleted", (await fixture.ClosePaneAsync(handle, id)).Type);
        else fixture.RevokePage();

        // Even if the helper reads the queued permit after close, only its
        // hidden child can now be ready. The parent must never become visible.
        paused.Ready.TrySetResult("ready");
        var reply = await pending.WaitAsync(TimeSpan.FromSeconds(5));
        if (transition == "revoke") Assert.AreEqual("DOCUMENT_HANDLE_INVALID", ErrorCode(reply));
        else Assert.IsFalse(JsonSerializer.SerializeToElement(reply.Payload).GetProperty("shown").GetBoolean());
        Assert.IsFalse(reveals.Contains(1));
        if (transition == "replace")
        {
            Assert.IsTrue(visible.SetEquals([2]));
            await fixture.ClosePaneAsync(handle, replacementId);
        }
        Assert.IsEmpty(visible);
    }

    [TestMethod]
    [DataRow("replaced")]
    [DataRow("revoked")]
    [DataRow("expired")]
    [DataRow("workspace")]
    public async Task PreparedPaneRequiresLivePermissionBeforeDisplay(string transition)
    {
        var firstStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var prepared = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var firstInput = new StringWriter();
        using var nextInput = new StringWriter();
        var resolver = new ShellPreviewHandlerResolver(_ => Guid.NewGuid().ToString("B"));
        var pane = new DocumentPreviewPane(_ => new DocumentPreviewFrame(1, _ => true, () => { }), resolver, async (_, token, connect) =>
        {
            bool first = firstStarted.TrySetResult();
            if (first) await prepared.Task;
            using var output = new StringReader("prepared\nready\n");
            if (!await connect(output, first ? firstInput : nextInput)) return false;
            await Task.Delay(Timeout.Infinite, token);
            return true;
        });
        var now = DateTimeOffset.UtcNow;
        using var fixture = new ActionFixture("protocol.pdf", pane, () => now);
        using var other = new ActionFixture();
        string handle = fixture.Grant("preview", "inlinePreview");
        var pending = fixture.PaneAsync(handle, 1);
        try
        {
            await firstStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
            switch (transition)
            {
                case "replaced":
                    var next = await fixture.PaneAsync(handle, 1).WaitAsync(TimeSpan.FromSeconds(5));
                    Assert.AreEqual("document.actionCompleted", next.Type);
                    Assert.IsTrue(JsonSerializer.SerializeToElement(next.Payload).GetProperty("shown").GetBoolean());
                    break;
                case "revoked": fixture.RevokePage(); break;
                case "expired": now += DocumentCapabilityStore.DefaultTtl; break;
                case "workspace": fixture.SwitchTo(other); break;
            }
        }
        finally
        {
            prepared.TrySetResult();
        }
        var reply = await pending.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.AreEqual("", firstInput.ToString(), "The retired child must not receive display permission.");
        if (transition == "replaced")
        {
            Assert.AreEqual("show" + Environment.NewLine, nextInput.ToString());
            Assert.AreEqual("document.actionCompleted", reply.Type);
            Assert.IsFalse(JsonSerializer.SerializeToElement(reply.Payload).GetProperty("shown").GetBoolean());
            return;
        }
        Assert.AreEqual(transition switch
        {
            "workspace" => "DOCUMENT_SESSION_STALE",
            "expired" => "DOCUMENT_HANDLE_EXPIRED",
            _ => "DOCUMENT_HANDLE_INVALID",
        }, ErrorCode(reply));
    }

    [TestMethod]
    [DataRow("dismiss")]
    [DataRow("otherPane")]
    [DataRow("rotateEpoch")]
    [DataRow("dismissThenRotate")]
    [DataRow("expired")]
    [DataRow("switchWorkspace")]
    [DataRow("unavailable")]
    public async Task PendingPreviewDistinguishesDismissalFromRevokedAccess(string transition)
    {
        var resolving = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var resume = new ManualResetEventSlim();
        var resolver = new ShellPreviewHandlerResolver(_ =>
        {
            resolving.TrySetResult();
            resume.Wait(TimeSpan.FromSeconds(15));
            return null;
        });
        var now = DateTimeOffset.UtcNow;
        using var fixture = new ActionFixture("protocol.pdf", new DocumentPreviewPane(_ => null, resolver), () => now);
        using var next = new ActionFixture();
        var handle = fixture.Grant("preview", "inlinePreview");
        var id = Guid.NewGuid();
        var pending = fixture.PaneAsync(handle, 1, id);
        try
        {
            await resolving.Task.WaitAsync(TimeSpan.FromSeconds(5));
            if (transition == "rotateEpoch")
                fixture.Controller.RotateCapabilityEpoch();
            else if (transition != "unavailable")
            {
                var close = await fixture.ClosePaneAsync(handle, transition == "otherPane" ? Guid.NewGuid() : id);
                Assert.AreEqual("document.actionCompleted", close.Type);
                if (transition == "expired") now += DocumentCapabilityStore.DefaultTtl;
                else fixture.RevokePage();
                if (transition == "switchWorkspace") fixture.SwitchTo(next);
                if (transition == "dismissThenRotate") fixture.Controller.RotateCapabilityEpoch();
            }
        }
        finally
        {
            resume.Set();
        }
        var reply = await pending.WaitAsync(TimeSpan.FromSeconds(5));
        if (transition is "otherPane" or "rotateEpoch" or "dismissThenRotate")
        {
            Assert.AreEqual("DOCUMENT_HANDLE_INVALID", ErrorCode(reply));
            return;
        }
        if (transition == "expired")
        {
            Assert.AreEqual("DOCUMENT_HANDLE_EXPIRED", ErrorCode(reply));
            return;
        }
        if (transition == "switchWorkspace")
        {
            Assert.AreEqual("DOCUMENT_SESSION_STALE", ErrorCode(reply));
            return;
        }
        Assert.AreEqual("document.actionCompleted", reply.Type);
        var payload = JsonSerializer.SerializeToElement(reply.Payload);
        Assert.AreEqual(id, payload.GetProperty("paneId").GetGuid());
        Assert.IsFalse(payload.GetProperty("shown").GetBoolean());
        Assert.IsFalse(payload.TryGetProperty("preview", out _));
        if (transition == "dismiss")
            Assert.AreEqual("DOCUMENT_HANDLE_INVALID", ErrorCode(await fixture.PaneAsync(handle, 1)));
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
        private readonly DocumentCapabilityStore _capabilities;
        private readonly FakeWebReplySink _sink = new();
        private readonly HttpClientHandler _transport = new();
        private readonly WorkspaceV2HttpGateway _gateway;
        private readonly WorkspaceDocumentOsAdapter _adapter;

        internal ActionFixture(string fileName = "local.txt", DocumentPreviewPane? pane = null,
            Func<DateTimeOffset>? clock = null, ILocalDocumentPreview? preview = null,
            Func<Func<Task>, Task>? queue = null)
        {
            _capabilities = new DocumentCapabilityStore(clock);
            string files = Directory.CreateDirectory(System.IO.Path.Combine(_root, "files")).FullName;
            Path = System.IO.Path.Combine(files, fileName);
            File.WriteAllText(Path, "test file");
            _gateway = new WorkspaceV2HttpGateway(
                () => throw new AssertFailedException("Native file action should use its existing handle."),
                _transport);
            WorkspaceDocumentBinding Binding() => new(_workspace, 1, Writable, _root, _gateway, []) { Phase = this.Phase };
            _adapter = new WorkspaceDocumentOsAdapter(Binding, _capabilities, _shell, preview ?? _shell,
                new WindowsLocalDocumentFilePicker(), null, null, null, pane: pane);
            Controller = new DocumentBrowseRequestController(_sink) { QueueAction = queue ?? Task.Run };
            Controller.SetWorkspace(_adapter);
        }

        internal WorkspaceSessionPhase Phase { get; set; } = WorkspaceSessionPhase.Idle;
        internal bool Writable { get; set; } = true;
        internal string Path { get; }
        internal List<(string Action, string Path)> Calls => _shell.Calls;
        internal DocumentBrowseRequestController Controller { get; }
        internal string Grant(params string[] actions) =>
            _capabilities.Issue(_workspace, 1, Guid.NewGuid(), System.IO.Path.GetFileName(Path), null, actions);

        internal string AddPreview(string relative, string contents)
        {
            string path = System.IO.Path.Combine(_root, "files", relative);
            Directory.CreateDirectory(System.IO.Path.GetDirectoryName(path)!);
            File.WriteAllText(path, contents);
            return _capabilities.Issue(_workspace, 1, Guid.NewGuid(), relative, null, ["preview"]);
        }

        internal void RevokePage() => _capabilities.RevokeAll();
        internal void SwitchTo(ActionFixture next) => Controller.SetWorkspace(next._adapter);

        internal async Task<FakeWebReplySink.Reply> ClosePaneAsync(string handle, Guid paneId)
        {
            string id = Guid.NewGuid().ToString();
            var payload = JsonSerializer.SerializeToElement(new { entryHandle = handle, mode = "paneClose", paneId });
            await Controller.DispatchAsync(new RoutedWebRequest("document.previewRequested", id, payload, "{}"));
            return _sink.Replies.Single(reply => reply.RequestId == id);
        }

        internal async Task<FakeWebReplySink.Reply> PaneAsync(string handle, double right, Guid? paneId = null)
        {
            string id = Guid.NewGuid().ToString();
            var payload = JsonSerializer.SerializeToElement(new
            {
                entryHandle = handle, mode = "pane", paneId = paneId ?? Guid.NewGuid(),
                bounds = new { left = 0.5, top = 0.2, right, bottom = 1 }
            });
            await Controller.DispatchAsync(new RoutedWebRequest("document.previewRequested", id, payload, "{}"));
            return _sink.Replies.Single(reply => reply.RequestId == id);
        }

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
