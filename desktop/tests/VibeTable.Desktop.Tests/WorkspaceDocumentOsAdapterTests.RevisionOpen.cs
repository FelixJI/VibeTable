using System.Text;
using System.Text.Json;
using VibeTable.Desktop.Services;
using VibeTable.Workspace.Diff;

namespace VibeTable.Desktop.Tests;

public sealed partial class WorkspaceDocumentOsAdapterTests
{
    private const string PinnedId = "44444444-4444-4444-8444-444444444444";

    [TestMethod]
    [DataRow("revision", false)]
    [DataRow("revision", true)]
    [DataRow("effective", true)]
    public async Task RevisionOpenUsesOnlyTheRequestedObjectWithoutAnEffectiveFile(string mode, bool sameRevision)
    {
        using var directory = new TemporaryDirectory();
        string leaf = WriteLeaf(directory.Path);
        var actions = new RecordingDocumentActions();
        var epochs = new FakeEpochLeaseSource();
        var calls = new List<string>();
        using var gateway = Gateway(RevisionHandler(calls, sameRevision ? "same" : "different"));
        using var adapter = RevisionAdapter(directory.Path, gateway, epochs, actions);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        string handle = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries.Single().EntryHandle;
        string revisionId = sameRevision ? RevisionId.ToString("D") : PinnedId;

        await controller.DispatchAsync(Request("document.openRequested", mode,
            RevisionPayload(handle, revisionId, mode), WorkspaceScope()));

        var reply = sink.Replies.Single();
        Assert.AreEqual("document.actionCompleted", reply.Type, JsonSerializer.Serialize(reply.Payload));
        Assert.IsTrue(JsonElement.DeepEquals(JsonSerializer.SerializeToElement(new { entryHandle = handle, action = "open" }),
            JsonSerializer.SerializeToElement(reply.Payload)));
        CollectionAssert.AreEqual(new[] { WorkspaceDocumentOsAdapter.QueryDocumentsMethod,
            WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod, WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod }, calls);
        Assert.AreEqual(epochs.LeaseCount, epochs.CompletedLeaseCount);
        (string action, string copy) = actions.Executed.Single();
        Assert.AreEqual("open", action);
        Assert.AreEqual($"revision.{Guid.Parse(revisionId):N}.json", Path.GetFileName(copy));
        Assert.AreEqual("output", Directory.GetParent(copy)!.Name);
        Assert.AreEqual(sameRevision ? "after" : "before", File.ReadAllText(copy));
        Assert.IsTrue(new FileInfo(copy).IsReadOnly);
        Assert.IsEmpty(Directory.GetFiles(Path.Combine(Directory.GetParent(copy)!.Parent!.FullName, "input")));
        Assert.AreEqual("local uncommitted changes", File.ReadAllText(leaf));
        Assert.IsFalse(new FileInfo(leaf).IsReadOnly);
        controller.RotateCapabilityEpoch();
        Assert.IsFalse(File.Exists(copy));
        Assert.IsEmpty(Directory.GetFileSystemEntries(Path.Combine(directory.Path, "sessions")));
    }

    [TestMethod]
    [DataRow("revision", "proof.txt", "application/pdf", ".pdf")]
    [DataRow("revision", "proof.txt", "application/pdf", ".pdf", true)]
    [DataRow("revision", "proof.TXT", "Application/PDF; version=1.7", ".pdf")]
    [DataRow("revision", "proof.pdf", "text/plain; charset=utf-8", ".txt")]
    [DataRow("revision", "proof.md", "text/plain", ".txt")]
    [DataRow("revision", "proof.csv", "text/plain", ".txt")]
    [DataRow("revision", "proof.txt", "text/markdown", ".md")]
    [DataRow("revision", "proof.txt", "text/csv", ".csv")]
    [DataRow("revision", "proof.txt", "application/json", ".json")]
    [DataRow("revision", "proof.txt", "image/jpeg", ".jpg")]
    [DataRow("revision", "proof.txt", "image/png", ".png")]
    [DataRow("revision", "proof.txt", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".docx")]
    [DataRow("revision", "proof.txt", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xlsx")]
    [DataRow("revision", "proof.txt", "application/vnd.openxmlformats-officedocument.presentationml.presentation", ".pptx")]
    [DataRow("revision", "proof.jpeg", "application/octet-stream", null)]
    [DataRow("revision", "proof.pdf", "application/json", ".json", true)]
    [DataRow("effective", "proof.pdf", "application/json", null)]
    [DataRow("revision", "proof.pdf", "application/octet-stream", null)]
    [DataRow("effective", "proof.pdf", "application/octet-stream", null)]
    [DataRow("effective", "proof.txt", "text/plain", ".txt")]
    [DataRow("effective", "proof.csv", "text/plain", null)]
    [DataRow("effective", "proof.jpeg", "image/jpeg", ".jpeg")]
    [DataRow("effective", "proof.md", "application/octet-stream", null)]
    [DataRow("effective", "proof.txt", "application/pdf", null)]
    [DataRow("effective", "proof.pdf", "text/plain", null)]
    [DataRow("revision", "proof.url", "application/pdf", null)]
    [DataRow("revision", "proof", "application/pdf", null)]
    [DataRow("revision", "proof.exe", "application/octet-stream", null)]
    [DataRow("effective", "proof.exe", "application/octet-stream", null)]
    [DataRow("revision", "proof.txt", "image/gif", null)]
    [DataRow("revision", "proof.txt", "application/unknown", null)]
    [DataRow("effective", "proof.txt", "application/unknown", null)]
    public async Task RevisionOpenAfterRenameUsesTargetMimeOnlyForPins(
        string mode, string currentName, string targetMime, string? expectedExtension, bool pinCurrent = false)
    {
        using var directory = new TemporaryDirectory();
        string folder = Directory.CreateDirectory(Path.Combine(directory.Path, "workspace", "files")).FullName;
        string leaf = Path.Combine(folder, currentName);
        File.WriteAllText(leaf, "local edits after rename");
        var actions = new RecordingDocumentActions();
        var calls = new List<string>();
        bool sameRevision = mode == "effective" || pinCurrent;
        using var gateway = Gateway(RevisionHandler(calls, sameRevision ? "same" : "different",
            currentName: currentName, targetMime: targetMime));
        using var adapter = RevisionAdapter(directory.Path, gateway, new FakeEpochLeaseSource(), actions);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        var entry = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries.Single();
        string revisionId = sameRevision ? RevisionId.ToString("D") : PinnedId;
        await controller.DispatchAsync(Request("document.openRequested", mode,
            RevisionPayload(entry.EntryHandle, revisionId, mode), WorkspaceScope()));

        var reply = sink.Replies.Single();
        Assert.AreEqual("local edits after rename", File.ReadAllText(leaf));
        if (expectedExtension is null)
        {
            Assert.AreEqual("operation.failed", reply.Type);
            Assert.AreEqual("DOCUMENT_REVISION_TYPE_UNSUPPORTED",
                JsonSerializer.SerializeToElement(reply.Payload).GetProperty("code").GetString());
            Assert.IsEmpty(actions.Executed);
            Assert.IsEmpty(Directory.GetFileSystemEntries(Path.Combine(directory.Path, "sessions")));
            if (currentName is "proof.url" or "proof.exe" or "proof") Assert.HasCount(1, calls);
            return;
        }
        Assert.AreEqual("document.actionCompleted", reply.Type, JsonSerializer.Serialize(reply.Payload));
        Assert.AreEqual(WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod, calls.Last());
        string copy = actions.Executed.Single().Path;
        Assert.AreEqual($"revision.{Guid.Parse(revisionId):N}{expectedExtension}", Path.GetFileName(copy));
        Assert.AreEqual(sameRevision ? "after" : "before", File.ReadAllText(copy));
        Assert.IsTrue(new FileInfo(copy).IsReadOnly);
    }

    [TestMethod]
    [DataRow("revision")]
    [DataRow("effective")]
    public async Task RevisionOpenMissingWorkingFileUsesDiffGrantButNeverGrantsLocalActions(string mode)
    {
        using var directory = new TemporaryDirectory();
        string leaf = WriteLeaf(directory.Path);
        File.Delete(leaf);
        var actions = new RecordingDocumentActions();
        bool follow = mode == "effective";
        using var gateway = Gateway(RevisionHandler([], follow ? "same" : "different"));
        using var adapter = RevisionAdapter(directory.Path, gateway, new FakeEpochLeaseSource(), actions);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        var entry = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries.Single();
        Assert.AreEqual("active", entry.Status);
        Assert.AreEqual("missing", entry.Availability);
        Assert.Contains("diff", entry.Capabilities);
        Assert.DoesNotContain("open", entry.Capabilities);
        foreach (Action<string> local in new Action<string>[] { adapter.Open, adapter.OpenWith, adapter.Reveal, adapter.Preview })
        {
            var denied = Assert.ThrowsExactly<DocumentCapabilityException>(() => local(entry.EntryHandle));
            Assert.AreEqual("DOCUMENT_CAPABILITY_DENIED", denied.Code);
        }
        Assert.IsEmpty(actions.Executed);

        await controller.DispatchAsync(Request("document.openRequested", mode,
            RevisionPayload(entry.EntryHandle, follow ? RevisionId.ToString("D") : PinnedId, mode), WorkspaceScope()));

        Assert.AreEqual("document.actionCompleted", sink.Replies.Single().Type);
        string copy = actions.Executed.Single().Path;
        Assert.IsTrue(new FileInfo(copy).IsReadOnly);
        Assert.AreEqual(follow ? "after" : "before", File.ReadAllText(copy));
        Assert.IsFalse(File.Exists(leaf));
    }

    [TestMethod]
    public async Task RevisionOpenCannotUseALocalOpenGrantWithoutDiffAuthority()
    {
        using var directory = new TemporaryDirectory();
        string leaf = WriteLeaf(directory.Path);
        var actions = new RecordingDocumentActions();
        var capabilities = new DocumentCapabilityStore();
        using var handler = new RecordingHandler(_ => throw new AssertFailedException("Unexpected history request."));
        using var gateway = Gateway(handler);
        var binding = new WorkspaceDocumentBinding(WorkspaceId, 7, true, Path.Combine(directory.Path, "workspace"),
            gateway, [WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod, WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod]);
        using var adapter = new WorkspaceDocumentOsAdapter(() => binding, capabilities, actions, new NoopPreview(),
            new NoopPicker(), new FakeEpochLeaseSource(), new InspectingDiffEngine(), Path.Combine(directory.Path, "sessions"));
        string handle = capabilities.Issue(WorkspaceId, 7, DocumentId, Path.GetRelativePath(binding.Root, leaf), RevisionId, ["open"]);
        var denied = await Assert.ThrowsExactlyAsync<DocumentCapabilityException>(() =>
            adapter.OpenRevisionAsync(handle, DocumentId, RevisionId, true, () => true));
        Assert.AreEqual("DOCUMENT_CAPABILITY_DENIED", denied.Code);
        Assert.IsEmpty(actions.Executed);
    }

    [TestMethod]
    [DataRow("revoked")]
    [DataRow("session-changed")]
    public async Task RevisionOpenRechecksDiffGrantAndBindingAtShellHandoff(string scenario)
    {
        using var directory = new TemporaryDirectory();
        WriteLeaf(directory.Path);
        var actions = new RecordingDocumentActions();
        var epochs = new FakeEpochLeaseSource();
        var capabilities = new DocumentCapabilityStore();
        var calls = new List<string>();
        using var gateway = Gateway(RevisionHandler(calls, "different"));
        var binding = new WorkspaceDocumentBinding(WorkspaceId, 7, true, Path.Combine(directory.Path, "workspace"),
            gateway, [WorkspaceDocumentOsAdapter.QueryDocumentsMethod, WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod,
                WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod]);
        using var adapter = new WorkspaceDocumentOsAdapter(() => binding, capabilities, actions, new NoopPreview(),
            new NoopPicker(), epochs, new InspectingDiffEngine(), Path.Combine(directory.Path, "sessions"));
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        var entry = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries.Single();
        epochs.BeforeUseCurrent = () =>
        {
            if (scenario == "revoked") capabilities.RevokeAll();
            else binding = binding with { SessionEpoch = 8 };
        };
        await controller.DispatchAsync(Request("document.openRequested", scenario,
            RevisionPayload(entry.EntryHandle, PinnedId), WorkspaceScope()));

        Assert.AreEqual(WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod, calls.Last());
        var reply = sink.Replies.Single();
        Assert.AreEqual("operation.failed", reply.Type);
        Assert.AreEqual(scenario == "revoked" ? "DOCUMENT_HANDLE_INVALID" : "DOCUMENT_SESSION_STALE",
            JsonSerializer.SerializeToElement(reply.Payload).GetProperty("code").GetString());
        Assert.IsEmpty(actions.Executed);
        Assert.IsEmpty(Directory.GetFileSystemEntries(Path.Combine(directory.Path, "sessions")));
    }

    [TestMethod]
    [DataRow("deleted")]
    [DataRow("wrong-owner")]
    [DataRow("wrong-revision")]
    [DataRow("same-different-hashes")]
    [DataRow("missing-history")]
    [DataRow("corrupt-history")]
    [DataRow("corrupt-effective")]
    [DataRow("changed-during-assert")]
    [DataRow("effective-metadata-changed")]
    [DataRow("stale")]
    [DataRow("stale-effective")]
    [DataRow("retired")]
    [DataRow("revoked")]
    [DataRow("unsafe-extension")]
    [DataRow("unsafe-mime")]
    public async Task RevisionOpenFailureNeverFallsBackToTheLiveFile(string scenario)
    {
        using var directory = new TemporaryDirectory();
        string leaf = WriteLeaf(directory.Path, scenario);
        var actions = new RecordingDocumentActions();
        var epochs = new FakeEpochLeaseSource();
        var calls = new List<string>();
        using var gateway = Gateway(RevisionHandler(calls, scenario));
        using var adapter = RevisionAdapter(directory.Path, gateway, epochs, actions);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        string handle = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries.Single().EntryHandle;
        if (scenario == "retired") epochs.BeforeUseCurrent = () => epochs.Current = false;
        if (scenario == "revoked") epochs.BeforeUseCurrent = controller.RotateCapabilityEpoch;
        bool follow = scenario is "stale-effective" or "corrupt-effective";
        string revisionId = follow || scenario == "same-different-hashes" ? RevisionId.ToString("D") : PinnedId;
        await controller.DispatchAsync(Request("document.openRequested", "reference",
            RevisionPayload(handle, revisionId, follow ? "effective" : "revision"), WorkspaceScope()));

        var reply = sink.Replies.Single();
        Assert.AreEqual("operation.failed", reply.Type);
        string expectedCode = scenario is "unsafe-extension" or "unsafe-mime"
            ? "DOCUMENT_REVISION_TYPE_UNSUPPORTED" : "DOCUMENT_REVISION_UNAVAILABLE";
        Assert.AreEqual(expectedCode, JsonSerializer.SerializeToElement(reply.Payload).GetProperty("code").GetString());
        Assert.IsFalse(JsonSerializer.Serialize(reply.Payload).Contains("private-path", StringComparison.Ordinal));
        Assert.IsEmpty(actions.Executed);
        Assert.AreEqual("local uncommitted changes", File.ReadAllText(leaf));
        Assert.IsEmpty(Directory.GetFileSystemEntries(Path.Combine(directory.Path, "sessions")));
        Assert.AreEqual(epochs.LeaseCount, epochs.CompletedLeaseCount);
        if (scenario is "retired" or "revoked" or "stale" or "stale-effective" or "effective-metadata-changed")
            Assert.AreEqual(WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod, calls.Last());
    }

    [TestMethod]
    [DataRow("missing-effective", DocumentDiffSessionFailure.Io)]
    [DataRow("corrupt-effective", DocumentDiffSessionFailure.Stale)]
    public async Task RevisionOpenDoesNotRelaxTwoSidedComparison(string scenario, DocumentDiffSessionFailure failure)
    {
        using var directory = new TemporaryDirectory();
        WriteLeaf(directory.Path);
        var actions = new RecordingDocumentActions();
        var calls = new List<string>();
        using var gateway = Gateway(RevisionHandler(calls, scenario, comparison: true));
        using var adapter = RevisionAdapter(directory.Path, gateway, new FakeEpochLeaseSource(), actions);
        string handle = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries.Single().EntryHandle;
        var result = await adapter.CompareAsync(handle, PinnedId, RevisionId.ToString("D"), CancellationToken.None);

        Assert.AreEqual(failure, result.Failure);
        Assert.IsNull(result.Session);
        CollectionAssert.AreEqual(new[] { WorkspaceDocumentOsAdapter.QueryDocumentsMethod,
            WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod }, calls);
        Assert.IsEmpty(actions.Executed);
        Assert.IsEmpty(Directory.GetFileSystemEntries(Path.Combine(directory.Path, "sessions")));
    }

    [TestMethod]
    public async Task RevisionOpenRejectsAmbiguousPayloadsWrongWorkspaceWrongDocumentAndStaleHandlesBeforeMaterializing()
    {
        using var directory = new TemporaryDirectory();
        WriteLeaf(directory.Path);
        var actions = new RecordingDocumentActions();
        var calls = new List<string>();
        using var gateway = Gateway(RevisionHandler(calls, "different"));
        using var adapter = RevisionAdapter(directory.Path, gateway, new FakeEpochLeaseSource(), actions);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        string handle = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries.Single().EntryHandle;
        string valid = RevisionPayload(handle, PinnedId);
        foreach (string invalid in new[]
        {
            JsonSerializer.Serialize(new { entryHandle = handle, revisionId = PinnedId }),
            JsonSerializer.Serialize(new { entryHandle = handle, mode = (string?)null }),
            JsonSerializer.Serialize(new { entryHandle = handle, mode = "revision", documentId = DocumentId }),
            JsonSerializer.Serialize(new { entryHandle = handle, mode = "effective", documentId = DocumentId }),
            JsonSerializer.Serialize(new { entryHandle = handle, mode = "effective", revisionId = RevisionId }),
            JsonSerializer.Serialize(new { entryHandle = handle, mode = "revision", documentId = DocumentId, revisionId = (string?)null }),
            valid.Replace("revision\"", "chooseApplication\""), valid.Replace("revision\"", "unknown\""),
            valid.Replace(PinnedId, Guid.Empty.ToString("D")), valid.Replace(PinnedId, " " + PinnedId),
            valid.Replace(DocumentId.ToString("D"), "bad"), valid[..^1] + ",\"path\":\"private-path\"}",
            valid[..^1] + ",\"mode\":\"revision\"}",
        })
        {
            await controller.DispatchAsync(Request("document.openRequested", "invalid", invalid, WorkspaceScope()));
            Assert.AreEqual("BAD_PAYLOAD", LastCode(), invalid);
        }
        await controller.DispatchAsync(Request("document.openRequested", "missing", valid));
        Assert.AreEqual("BAD_WORKSPACE_SCOPE", LastCode());
        await controller.DispatchAsync(Request("document.openRequested", "other", valid,
            WorkspaceScope() with { WorkspaceId = Guid.NewGuid() }));
        Assert.AreEqual("DOCUMENT_SESSION_STALE", LastCode());
        await controller.DispatchAsync(Request("document.openRequested", "old", valid,
            WorkspaceScope() with { SessionEpoch = 6 }));
        Assert.AreEqual("DOCUMENT_SESSION_STALE", LastCode());
        await controller.DispatchAsync(Request("document.openRequested", "mismatch",
            valid.Replace(DocumentId.ToString("D"), Guid.NewGuid().ToString("D")), WorkspaceScope()));
        Assert.AreEqual("DOCUMENT_REVISION_UNAVAILABLE", LastCode());
        // A valid pin is not a valid follow request when it differs from this handle's effective ID.
        await controller.DispatchAsync(Request("document.openRequested", "stale-effective",
            RevisionPayload(handle, PinnedId, "effective"), WorkspaceScope()));
        Assert.AreEqual("DOCUMENT_REVISION_UNAVAILABLE", LastCode());
        controller.RotateCapabilityEpoch();
        await controller.DispatchAsync(Request("document.openRequested", "expired", valid, WorkspaceScope()));
        Assert.AreEqual("DOCUMENT_HANDLE_INVALID", LastCode());
        Assert.IsEmpty(actions.Executed);
        CollectionAssert.AreEqual(new[] { WorkspaceDocumentOsAdapter.QueryDocumentsMethod }, calls);

        string? LastCode() => JsonSerializer.SerializeToElement(sink.Replies.Last().Payload).GetProperty("code").GetString();
    }

    [TestMethod]
    [DataRow("revision")]
    [DataRow("effective")]
    public async Task RevisionOpenTestModeSeparatesReferenceBytesFromUncommittedEdits(string referenceMode)
    {
        using var directory = new TemporaryDirectory();
        WriteLeaf(directory.Path);
        var shell = new RecordingDocumentActions();
        var actions = new TestModeLocalDocumentActions(directory.Path, () => null, shell);
        bool follow = referenceMode == "effective";
        string revisionId = follow ? RevisionId.ToString("D") : PinnedId;
        using var gateway = Gateway(RevisionHandler([], follow ? "same" : "different"));
        using var adapter = RevisionAdapter(directory.Path, gateway, new FakeEpochLeaseSource(), actions);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        string handle = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries.Single().EntryHandle;
        string arm = Path.Combine(directory.Path, "document-open-arm.txt");
        string result = Path.Combine(directory.Path, "document-open-result.json");
        foreach (string mode in new[] { referenceMode, "default", "chooseApplication" })
        {
            bool reference = mode == referenceMode;
            Guid operationId = Guid.NewGuid();
            File.WriteAllText(arm, operationId.ToString("D"));
            string payload = mode switch
            {
                "revision" or "effective" => RevisionPayload(handle, revisionId, mode),
                "chooseApplication" => JsonSerializer.Serialize(new { entryHandle = handle, mode }),
                _ => JsonSerializer.Serialize(new { entryHandle = handle }),
            };
            await controller.DispatchAsync(Request("document.openRequested", "observe", payload, WorkspaceScope()));
            var reply = sink.Replies.Last();
            Assert.AreEqual("document.actionCompleted", reply.Type, JsonSerializer.Serialize(reply.Payload));
            Assert.IsFalse(JsonSerializer.Serialize(reply.Payload).Contains("bytesBase64", StringComparison.Ordinal));
            Assert.IsFalse(File.Exists(arm));
            using var evidence = JsonDocument.Parse(File.ReadAllText(result));
            JsonElement observation = evidence.RootElement;
            Assert.AreEqual(operationId, observation.GetProperty("operationId").GetGuid());
            Assert.AreEqual(Environment.ProcessId, observation.GetProperty("hostProcessId").GetInt32());
            Assert.AreEqual(mode == "chooseApplication" ? mode : "open", observation.GetProperty("action").GetString());
            Assert.AreEqual(reference, observation.GetProperty("readOnly").GetBoolean());
            string expected = reference ? (follow ? "after" : "before") : "local uncommitted changes";
            CollectionAssert.AreEqual(Encoding.UTF8.GetBytes(expected),
                observation.GetProperty("bytesBase64").GetBytesFromBase64());
        }
        await controller.DispatchAsync(Request("document.openRequested", "unarmed",
            RevisionPayload(handle, revisionId, referenceMode), WorkspaceScope()));
        Assert.AreEqual("operation.failed", sink.Replies.Last().Type);
        Assert.IsEmpty(shell.Executed);
    }

    [TestMethod]
    public void RevisionOpenTestModePreservesOnlyTheSeparatelyArmedNativeJourney()
    {
        using var directory = new TemporaryDirectory();
        var shell = new RecordingDocumentActions();
        string native = Path.Combine(directory.Path, $"document-native-{Guid.NewGuid():D}.txt");
        var actions = new TestModeLocalDocumentActions(directory.Path, () => native, shell);
        actions.Open(native);
        Assert.ThrowsExactly<FileNotFoundException>(() => actions.Open(Path.Combine(directory.Path, "other.txt")));
        CollectionAssert.AreEqual(new[] { ("open", native) }, shell.Executed);
    }

    [TestMethod]
    public async Task RevisionOpenProtectsBusyCopiesUntilTheBrokerCanCleanThem()
    {
        using var directory = new TemporaryDirectory();
        using var broker = new DocumentDiffArtifactBroker(directory.Path);
        using var operation = broker.CreateOperation(Guid.NewGuid(), WorkspaceId, 7);
        File.WriteAllText(operation.HistoricalInputPath, "before");
        string copy = operation.PrepareArtifact(DocumentDiffArtifactKind.RevisionCopy, "revision.txt");
        await using (var inputs = await operation.OpenVerifiedInputsAsync(BeforeHash, AfterHash, CancellationToken.None))
        {
            inputs.ConfirmSourceStable();
            operation.Complete(Guid.NewGuid());
        }
        using (File.OpenRead(copy))
        {
            broker.CloseRevisionCopies();
            Assert.IsTrue(new FileInfo(copy).IsReadOnly);
        }
        broker.CleanupExpired();
        Assert.IsFalse(File.Exists(copy));
    }

    [TestMethod]
    public async Task RevisionOpenReplacementBrokerRetriesOnlyDisposedClosingCopiesAfterExternalReaderExits()
    {
        using var directory = new TemporaryDirectory();
        WriteLeaf(directory.Path);
        var actions = new RecordingDocumentActions();
        using var gateway = Gateway(RevisionHandler([], "different"));
        using var adapter = RevisionAdapter(directory.Path, gateway, new FakeEpochLeaseSource(), actions);
        var sink = new FakeWebReplySink();
        var controller = new DocumentBrowseRequestController(sink);
        controller.SetWorkspace(adapter);
        var entry = (await adapter.ListGlobalAsync(CancellationToken.None)).Entries.Single();
        await controller.DispatchAsync(Request("document.openRequested", "pin",
            RevisionPayload(entry.EntryHandle, PinnedId), WorkspaceScope()));
        string copy = actions.Executed.Single().Path;
        string root = Path.Combine(directory.Path, "sessions");
        string manifest = Path.Combine(Directory.GetParent(copy)!.Parent!.FullName, "manifest.json");
        try
        {
            using (File.OpenRead(copy)) adapter.CloseDiffSessions();
            // Even after expiry, a closing manifest alone is not an ownership transfer.
            var later = new PublicationTimeProvider { Now = DateTimeOffset.UtcNow.AddDays(2) };
            using (var observer = new DocumentDiffArtifactBroker(root, timeProvider: later))
            {
                observer.CleanupExpired();
                Assert.IsTrue(File.Exists(copy));
            }
            using var externalReader = File.OpenRead(copy);
            adapter.Dispose();
            using var replacement = new DocumentDiffArtifactBroker(root);
            Assert.IsTrue(new FileInfo(copy).IsReadOnly);
            string closing = File.ReadAllText(manifest);
            using var parsed = JsonDocument.Parse(closing);
            Assert.AreEqual("closing", parsed.RootElement.GetProperty("state").GetString());
            externalReader.Dispose();

            // A substituted manifest may not use the same-process handoff to authorize extra files.
            string unknown = Path.Combine(Path.GetDirectoryName(copy)!, "unrelated.txt");
            File.WriteAllText(unknown, "preserve");
            var altered = System.Text.Json.Nodes.JsonNode.Parse(closing)!;
            altered["knownFiles"]!.AsArray().Add("output/unrelated.txt");
            altered["ownerProcessStartedAt"] = DateTimeOffset.UnixEpoch;
            File.WriteAllText(manifest, altered.ToJsonString());
            // A forged dead owner must not make a failed handoff fall through to orphan cleanup.
            using (var future = new DocumentDiffArtifactBroker(root, timeProvider: later))
                future.CleanupExpired();
            Assert.IsTrue(File.Exists(copy));
            Assert.AreEqual("preserve", File.ReadAllText(unknown));
            File.Delete(unknown);
            // Restoring the original structure with different whitespace must allow the retry.
            File.WriteAllText(manifest, JsonSerializer.Serialize(parsed.RootElement));

            replacement.CleanupExpired();
            Assert.IsFalse(File.Exists(copy));
            Assert.IsEmpty(Directory.GetFileSystemEntries(root));
        }
        finally
        {
            // A failing regression must still allow the test fixture to reclaim its own read-only copy.
            if (File.Exists(copy)) new FileInfo(copy).IsReadOnly = false;
        }
    }

    private static string RevisionPayload(string entryHandle, string revisionId, string mode = "revision")
        => JsonSerializer.Serialize(new { entryHandle, mode, documentId = DocumentId, revisionId });

    private static string WriteLeaf(string root, string scenario = "different")
    {
        string folder = Directory.CreateDirectory(Path.Combine(root, "workspace", "files")).FullName;
        string path = Path.Combine(folder, scenario == "unsafe-extension" ? "sample.url" : "sample.json");
        File.WriteAllText(path, "local uncommitted changes");
        return path;
    }

    private static WorkspaceDocumentOsAdapter RevisionAdapter(string root, WorkspaceV2HttpGateway gateway,
        FakeEpochLeaseSource epochs, ILocalDocumentActions actions, ILocalDocumentFilePicker? picker = null,
        string? replicaRoot = null)
        => Adapter(Path.Combine(root, "workspace"), gateway,
            [WorkspaceDocumentOsAdapter.QueryDocumentsMethod, WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod,
                WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod], epochs,
            new ScriptedDiffEngine(() => throw new AssertFailedException("Opening must not compare.")),
            Path.Combine(root, "sessions"), picker: picker, actions: actions, replicaRoot: replicaRoot);

    private static RecordingHandler RevisionHandler(List<string> calls, string scenario, bool comparison = false,
        string? currentName = null, string? targetMime = null)
        => new(request =>
        {
            using var body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            JsonElement root = body.RootElement;
            string method = root.GetProperty("method").GetString()!;
            calls.Add(method);
            if (method == WorkspaceDocumentOsAdapter.QueryDocumentsMethod)
                return RpcSuccess(root, DocumentQueryResult(FileDocumentSummary(
                    currentName ?? (scenario == "unsafe-extension" ? "sample.url" : "sample.json"),
                    currentName is null ? 3UL : 2UL)));
            bool same = !comparison && scenario is
                ("same" or "same-different-hashes" or "stale-effective" or "corrupt-effective");
            string historical = same ? RevisionId.ToString("D") : PinnedId;
            JsonElement parameters = root.GetProperty("params");
            Assert.AreEqual(DocumentId, parameters.GetProperty("documentId").GetGuid());
            Assert.AreEqual(historical, parameters.GetProperty("historicalRevisionId").GetString());
            Assert.AreEqual(RevisionId, parameters.GetProperty("expectedEffectiveRevisionId").GetGuid());
            bool materialize = method == WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod;
            if (materialize)
            {
                Assert.AreEqual(!comparison, parameters.GetProperty("historicalOnly").GetBoolean());
                using var grant = JsonDocument.Parse(DecodeGrant(request));
                Assert.AreEqual(parameters.GetProperty("pathGrant").GetString(), grant.RootElement.GetProperty("grantId").GetString());
                Assert.AreEqual("document-diff-materialize", grant.RootElement.GetProperty("purpose").GetString());
                string destination = grant.RootElement.GetProperty("path").GetString()!;
                Assert.AreEqual("input", Path.GetFileName(destination));
                if (scenario == "deleted") return Failure("filehistory.document_deleted");
                // The unrelated effective object is absent. A reference may read only the requested side.
                string content = same && scenario != "same-different-hashes" ? "after" : "before";
                if (scenario == "corrupt-history" || (same && scenario == "corrupt-effective")) content = "tamper";
                if (scenario != "missing-history") File.WriteAllText(Path.Combine(destination, "historical.content"), content);
                if (comparison && scenario != "missing-effective")
                    File.WriteAllText(Path.Combine(destination, "effective.content"), scenario == "corrupt-effective" ? "error" : "after");
            }
            else
            {
                Assert.AreEqual(WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod, method);
                Assert.IsFalse(parameters.TryGetProperty("historicalOnly", out _));
                Assert.AreEqual(same ? AfterHash : BeforeHash, parameters.GetProperty("expectedHistoricalContentHash").GetString());
                Assert.AreEqual(AfterHash, parameters.GetProperty("expectedEffectiveContentHash").GetString());
                if (scenario == "stale-effective") return Failure("filehistory.effective_revision_stale");
            }
            string result = DiffPair(materialize).Replace(PinnedId, historical);
            if (!comparison) targetMime ??= "application/json";
            if (materialize && targetMime is not null)
            {
                var pair = System.Text.Json.Nodes.JsonNode.Parse(result)!;
                pair["historicalMimeType"] = targetMime;
                if (same)
                {
                    pair["effectiveMimeType"] = targetMime;
                    pair["historicalFormalVersion"] = 2;
                }
                if (scenario == "draft")
                {
                    pair["historicalRevisionOrdinal"] = 8;
                    pair["historicalFormalVersion"] = null;
                }
                result = pair.ToJsonString();
            }
            if (same && scenario != "same-different-hashes") result = result.Replace(BeforeHash, AfterHash);
            return RpcSuccess(root, scenario switch
            {
                "wrong-owner" => result.Replace(DocumentId.ToString("D"), Guid.NewGuid().ToString("D")),
                "wrong-revision" => result.Replace(PinnedId, Guid.NewGuid().ToString("D")),
                "unsafe-mime" => result.Replace("application/json", "application/x-msdownload"),
                "stale" => result.Replace("\"stable\":true", "\"stable\":false"),
                "effective-metadata-changed" when !materialize => result.Replace(AfterHash, BeforeHash),
                "changed-during-assert" when !materialize => result.Replace(BeforeHash, AfterHash),
                _ => result,
            });

            HttpResponseMessage Failure(string code) => Json(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = root.GetProperty("id"), wire = root.GetProperty("wire"),
                error = new { code, message = "private-path", retryable = false },
            }));
        });
}
