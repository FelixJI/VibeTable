using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using VibeTable.Infrastructure.Rpc;
using VibeTable.Contracts;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class HostSessionFileBrokerTests
{
    [TestMethod]
    public async Task WriteCommitsAtomicallyAndRepeatedReceiptDoesNotRewriteFile()
    {
        await using var f = new Fixture();
        string target = Path.Combine(f.Root, "结果.csv");
        File.WriteAllText(target, "old");
        string grant = await f.Issue(target, true);
        string transfer = (await f.Call("openWrite", new { grantId = grant })).GetProperty("transferId").GetString()!;
        await f.Call("write", new { transferId = transfer, offset = 0, base64 = Convert.ToBase64String(Encoding.UTF8.GetBytes("new")) });
        Assert.AreEqual("old", File.ReadAllText(target));
        Assert.AreEqual(1, f.Leases);
        JsonElement receipt = await f.Call("finishWrite", new { transferId = transfer, commit = true });
        Assert.IsTrue(receipt.GetProperty("committed").GetBoolean());
        Assert.AreEqual("new", File.ReadAllText(target));
        Assert.AreEqual(0, f.Leases);
        File.WriteAllText(target, "later");
        await f.Call("finishWrite", new { transferId = transfer, commit = true });
        Assert.AreEqual("later", File.ReadAllText(target));
        Assert.AreEqual(1, Directory.GetFiles(f.Root).Length);
        await Assert.ThrowsAsync<InvalidOperationException>(() => f.Call("openWrite", new { grantId = grant }));
    }

    [TestMethod]
    public async Task DownloadTargetUsesSameDirectoryTempAndValidatesSelectedPath()
    {
        await using var f = new Fixture();
        string target = Path.Combine(f.Root, "看板.png");
        File.WriteAllText(target, "old");
        HostDownloadTarget opened = await f.Broker.OpenDownloadTargetAsync(target);
        Assert.AreEqual(Path.GetDirectoryName(target), Path.GetDirectoryName(opened.TemporaryPath));
        Assert.AreEqual("看板.png", opened.DisplayName);
        await Assert.ThrowsAsync<IOException>(() => f.Broker.OpenDownloadTargetAsync("relative.csv"));
        await Assert.ThrowsAsync<IOException>(() =>
            f.Broker.OpenDownloadTargetAsync(Path.Combine(f.Root, "bad|name.csv")));
        await f.Broker.CompleteDownloadAsync(opened.Id, commit: false);
        Assert.AreEqual("old", File.ReadAllText(target));
        Assert.AreEqual(1, Directory.GetFiles(f.Root).Length);
        Assert.AreEqual(0, f.Leases);
    }

    [TestMethod]
    public async Task DownloadSettlementRefusesConflictingOutcomeAndUnknownId()
    {
        await using var f = new Fixture();
        string target = Path.Combine(f.Root, "out.csv");
        File.WriteAllText(target, "old");
        HostDownloadTarget opened = await f.Broker.OpenDownloadTargetAsync(target);
        File.WriteAllText(opened.TemporaryPath, "new");
        await f.Broker.CompleteDownloadAsync(opened.Id, commit: true);
        Assert.AreEqual("new", File.ReadAllText(target));
        // Already committed: a late cancellation must not flip the outcome.
        await Assert.ThrowsAsync<IOException>(() =>
            f.Broker.CompleteDownloadAsync(opened.Id, commit: false));
        Assert.AreEqual("new", File.ReadAllText(target));
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            f.Broker.CompleteDownloadAsync("download-unknown", commit: true));
        Assert.AreEqual(0, f.Leases);
    }

    [TestMethod]
    public async Task SettledDownloadReceiptsDoNotExhaustActiveSlots()
    {
        await using var f = new Fixture();
        string target = Path.Combine(f.Root, "out.csv");
        for (int i = 0; i < 300; i++)
        {
            HostDownloadTarget opened = await f.Broker.OpenDownloadTargetAsync(target);
            File.WriteAllText(opened.TemporaryPath, "new");
            await f.Broker.CompleteDownloadAsync(opened.Id, commit: true);
        }
        Assert.AreEqual("new", File.ReadAllText(target));
        Assert.AreEqual(0, f.Leases);
    }

    [TestMethod]
    public async Task LockedTerminalFilesReleaseSlotsAndKeepBoundedRetryableCleanup()
    {
        await using var f = new Fixture();
        string target = Path.Combine(f.Root, "locked.csv");
        File.WriteAllText(target, "old");
        var downloads = new List<HostDownloadTarget>();
        var locks = new List<FileStream>();
        try
        {
            for (int i = 0; i < 128; i++)
            {
                HostDownloadTarget opened = await f.Broker.OpenDownloadTargetAsync(target);
                downloads.Add(opened);
                File.WriteAllText(opened.TemporaryPath, "new");
                locks.Add(new FileStream(opened.TemporaryPath, FileMode.Open, FileAccess.Read, FileShare.None));
                await Assert.ThrowsAsync<IOException>(() => f.Broker.CompleteDownloadAsync(opened.Id, false));
                Assert.IsTrue(File.Exists(opened.TemporaryPath));
                Assert.AreEqual(0, f.Leases);
            }
            f.Clock.Now = f.Clock.Now.AddMinutes(6);
            IOException full = await Assert.ThrowsAsync<IOException>(() => f.Broker.OpenDownloadTargetAsync(target));
            Assert.AreEqual("Too many pending dashboard cleanups.", full.Message);
            Assert.AreEqual(0, f.Leases);
            Assert.AreEqual("old", File.ReadAllText(target));
        }
        finally
        {
            foreach (FileStream locked in locks) locked.Dispose();
            foreach (HostDownloadTarget opened in downloads)
                await f.Broker.CompleteDownloadAsync(opened.Id, false);
        }
        HostDownloadTarget next = await f.Broker.OpenDownloadTargetAsync(target);
        await f.Broker.CompleteDownloadAsync(next.Id, false);
        Assert.AreEqual(1, Directory.GetFiles(f.Root).Length);
        Assert.AreEqual(0, f.Leases);
    }

    [TestMethod]
    [DataRow(true)]
    [DataRow(false)]
    public async Task ExpiryOrCancellationFencesTheTargetBeforeTheDownloadWriterExits(bool expires)
    {
        await using var f = new Fixture();
        string target = Path.Combine(f.Root, "existing.csv");
        File.WriteAllText(target, "previous");
        var download = await f.Broker.OpenDownloadTargetAsync(target);
        var writer = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var invalidated = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Assert.IsTrue(await f.Broker.AttachDownloadTerminationAsync(download.Id, () => writer.Task));
        using (var stream = new FileStream(download.TemporaryPath, FileMode.Create, FileAccess.Write, FileShare.None))
        {
            stream.Write("partial"u8);
            Task termination = expires
                ? f.Broker.ExpireDownloadAsync(download.Id, () => invalidated.TrySetResult())
                : f.Broker.RetireDownloadAsync(download.Id, () => invalidated.TrySetResult());
            await invalidated.Task.WaitAsync(TimeSpan.FromSeconds(2));
            Assert.IsFalse(termination.IsCompleted);
            Assert.IsTrue(File.Exists(download.TemporaryPath));
            Assert.AreEqual("previous", File.ReadAllText(target));
            stream.Close();
            writer.SetResult();
            await termination.WaitAsync(TimeSpan.FromSeconds(2));
        }
        if (expires)
            await Assert.ThrowsExactlyAsync<TimeoutException>(() => f.Broker.CompleteDownloadAsync(download.Id, true));
        else
            await Assert.ThrowsExactlyAsync<OperationCanceledException>(() => f.Broker.CompleteDownloadAsync(download.Id, true));
        Assert.IsFalse(File.Exists(download.TemporaryPath));
        Assert.AreEqual("previous", File.ReadAllText(target));
        Assert.AreEqual(0, f.Leases);
    }

    [TestMethod]
    public async Task CommitChecksTheHostDeadlineWithoutDependingOnTheTimer()
    {
        await using var f = new Fixture();
        string target = Path.Combine(f.Root, "deadline.csv");
        File.WriteAllText(target, "old");
        HostDownloadTarget opened = await f.Broker.OpenDownloadTargetAsync(target);
        File.WriteAllText(opened.TemporaryPath, "new");
        f.Clock.Now = opened.Deadline;
        await Assert.ThrowsAsync<TimeoutException>(() => f.Broker.CompleteDownloadAsync(opened.Id, true));
        Assert.AreEqual("old", File.ReadAllText(target));
        Assert.IsFalse(File.Exists(opened.TemporaryPath));
        Assert.AreEqual(0, f.Leases);
    }

    [TestMethod]
    public async Task OpenDownloadTargetAfterRetireDoesNotLeakTheEpochLease()
    {
        await using var f = new Fixture();
        f.Broker.Retire();
        await f.Broker.DrainCompletion.WaitAsync(TimeSpan.FromSeconds(2));
        // The epoch is still live; only the broker is retired, so the capture
        // succeeds and the cancelled gate wait must still release the lease.
        await Assert.ThrowsAsync<OperationCanceledException>(() =>
            f.Broker.OpenDownloadTargetAsync(Path.Combine(f.Root, "late.csv")));
        Assert.AreEqual(0, f.Leases);
    }

    [TestMethod]
    public async Task RetiredDownloadCancelsTheWebViewBeforeCleanupAndRefusesLateCommit()
    {
        await using var f = new Fixture();
        string target = Path.Combine(f.Root, "board.png");
        File.WriteAllText(target, "old");
        HostDownloadTarget opened = await f.Broker.OpenDownloadTargetAsync(target);
        File.WriteAllText(opened.TemporaryPath, "partial");
        int terminated = 0;
        // Simulate the bridge: retirement cancels the WebView2 download, and
        // its interrupted settlement performs the cleanup afterwards.
        Assert.IsTrue(await f.Broker.AttachDownloadTerminationAsync(opened.Id, () =>
        {
            Interlocked.Increment(ref terminated);
            return f.Broker.CompleteDownloadAsync(opened.Id, commit: false);
        }));

        f.Epoch.Cancel();
        await f.Broker.DrainCompletion.WaitAsync(TimeSpan.FromSeconds(5));

        Assert.AreEqual(1, terminated);
        Assert.AreEqual("old", File.ReadAllText(target));
        Assert.IsFalse(File.Exists(opened.TemporaryPath));
        Assert.AreEqual(0, f.Leases);
        // A WebView completion that arrives after the drain cannot flip the
        // already-settled outcome into a commit.
        await Assert.ThrowsAsync<OperationCanceledException>(() =>
            f.Broker.CompleteDownloadAsync(opened.Id, commit: true));
        Assert.AreEqual("old", File.ReadAllText(target));
    }

    [TestMethod]
    public async Task DrainTimeoutPreservesWriterUntilALateTerminalSettlement()
    {
        await using var f = new Fixture(shortDrain: true);
        string target = Path.Combine(f.Root, "late.png");
        File.WriteAllText(target, "old");
        HostDownloadTarget opened = await f.Broker.OpenDownloadTargetAsync(target);
        File.WriteAllText(opened.TemporaryPath, "partial");
        Assert.IsTrue(await f.Broker.AttachDownloadTerminationAsync(opened.Id, () => Task.CompletedTask));
        f.ExpectDrainFailure = true;
        f.Epoch.Cancel();
        await Assert.ThrowsAsync<TimeoutException>(() =>
            f.Broker.DrainCompletion.WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.AreEqual("old", File.ReadAllText(target));
        Assert.IsTrue(File.Exists(opened.TemporaryPath));
        Assert.AreEqual(1, f.Leases);
        // The write ends interrupted; its late settlement performs the
        // cleanup the drain could not do against a locked file.
        await f.Broker.CompleteDownloadAsync(opened.Id, commit: false);
        Assert.IsFalse(File.Exists(opened.TemporaryPath));
        Assert.AreEqual("old", File.ReadAllText(target));
        Assert.AreEqual(0, f.Leases);
        Assert.IsFalse(await f.Broker.AttachDownloadTerminationAsync(opened.Id, () => Task.CompletedTask));
    }

    [TestMethod]
    public async Task RetiringEpochClosesWritersAndCannotCommitIntoNewWorkspace()
    {
        await using var f = new Fixture();
        string target = Path.Combine(f.Root, "export.csv");
        File.WriteAllText(target, "old");
        string grant = await f.Issue(target, true);
        string transfer = (await f.Call("openWrite", new { grantId = grant })).GetProperty("transferId").GetString()!;
        await f.Call("write", new { transferId = transfer, offset = 0, base64 = "bmV3" });
        f.Epoch.Cancel();
        await f.Broker.DrainCompletion.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.AreEqual(0, f.Leases);
        Assert.AreEqual("old", File.ReadAllText(target));
        Assert.AreEqual(1, Directory.GetFiles(f.Root).Length);
        await Assert.ThrowsAsync<OperationCanceledException>(() => f.Call("finishWrite", new { transferId = transfer, commit = true }));
    }

    [TestMethod]
    public async Task ImportReservationSurvivesAdmissionExpiryAndRepeatedReleaseCannotUndoConsume()
    {
        await using var f = new Fixture();
        string source = Path.Combine(f.Root, "源.csv");
        File.WriteAllText(source, "x\n1");
        string grant = await f.Issue(source, false);
        string reserved = (await f.Call("reserveImport", new { grantId = grant, token = "plan" })).GetProperty("reservationId").GetString()!;
        Assert.AreEqual(reserved, (await f.Call("reserveImport", new { grantId = grant, token = "plan" })).GetProperty("reservationId").GetString());
        await Assert.ThrowsAsync<InvalidOperationException>(() => f.Call("reserveImport", new { grantId = grant, token = "different" }));
        f.Clock.Now = f.Clock.Now.AddMinutes(6);
        _ = await f.Issue(source, false); // Pruning must preserve an active reservation past admission expiry.
        await f.Call("settleImport", new { reservationId = reserved, outcome = "consumed" });
        await f.Broker.RevokeAsync(grant);
        _ = await f.Issue(source, false); // Revocation must not erase an unexpired consumed receipt.
        await f.Call("settleImport", new { reservationId = reserved, outcome = "consumed" });
        await Assert.ThrowsAsync<IOException>(() => f.Call("settleImport", new { reservationId = reserved, outcome = "released" }));
        await Assert.ThrowsAsync<InvalidOperationException>(() => f.Call("openRead", new { grantId = grant }));
    }

    [TestMethod]
    public async Task RevokedImportCannotBeReleasedBackToAvailable()
    {
        await using var f = new Fixture();
        string source = Path.Combine(f.Root, "source.csv");
        File.WriteAllText(source, "x");
        string grant = await f.Issue(source, false);
        string reserved = (await f.Call("reserveImport", new { grantId = grant, token = "plan" })).GetProperty("reservationId").GetString()!;
        await f.Broker.RevokeAsync(grant);
        await Assert.ThrowsAsync<IOException>(() => f.Call("settleImport", new { reservationId = reserved, outcome = "released" }));
        await Assert.ThrowsAsync<InvalidOperationException>(() => f.Call("openRead", new { grantId = grant }));
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task ExpiredRevokedImportReservationsDoNotExhaustTheBroker(bool revokeRun)
    {
        await using var f = new Fixture();
        string source = Path.Combine(f.Root, "revoked-import.csv");
        File.WriteAllText(source, "x\n1");
        for (int i = 0; i < 129; i++)
        {
            string runId = "run-" + i;
            string grant = (await f.Broker.IssueAsync(source, false, runId, CancellationToken.None,
                purpose: "import")).GetProperty("grantId").GetString()!;
            string reservation = (await f.Call("reservePluginImport", new { grantId = grant, runId, token = "plan-" + i }))
                .GetProperty("reservationId").GetString()!;
            if (revokeRun) await f.Broker.RevokeRunAsync(runId);
            else await f.Broker.RevokeAsync(grant);
            await Assert.ThrowsAsync<IOException>(() => f.Call("settleImport", new { reservationId = reservation, outcome = "released" }));
            f.Clock.Now = f.Clock.Now.AddMinutes(6);
        }
    }

    [TestMethod]
    public async Task PluginGrantRequiresMatchingRunDirectionAndCompleteReadConsumesIt()
    {
        await using var f = new Fixture();
        string source = Path.Combine(f.Root, "plugin.txt");
        File.WriteAllText(source, "data");
        JsonElement descriptor = await f.Broker.IssueAsync(source, false, "run-1", CancellationToken.None);
        Assert.IsFalse(descriptor.GetRawText().Contains(f.Root, StringComparison.Ordinal));
        string grant = descriptor.GetProperty("grantId").GetString()!;
        await Assert.ThrowsAsync<InvalidOperationException>(() => f.Call("openRead", new { grantId = grant, runId = "run-2" }));
        await Assert.ThrowsAsync<InvalidOperationException>(() => f.Call("openWrite", new { grantId = grant, runId = "run-1" }));
        string transfer = (await f.Call("openRead", new { grantId = grant, runId = "run-1" })).GetProperty("transferId").GetString()!;
        Assert.AreEqual("ZGF0YQ==", (await f.Call("read", new { transferId = transfer, maxBytes = 1024 })).GetProperty("base64").GetString());
        Assert.IsTrue((await f.Call("read", new { transferId = transfer, maxBytes = 1024 })).GetProperty("eof").GetBoolean());
        await f.Call("closeRead", new { transferId = transfer });
        await Assert.ThrowsAsync<InvalidOperationException>(() => f.Call("openRead", new { grantId = grant, runId = "run-1" }));
        Assert.AreEqual(0, f.Leases);
    }

    [TestMethod]
    public async Task AbortPreservesTargetAndExpiredReceiptsDoNotExhaustSession()
    {
        await using var f = new Fixture();
        string target = Path.Combine(f.Root, "result.csv");
        File.WriteAllText(target, "old");
        for (int i = 0; i < 130; i++)
        {
            string grant = await f.Issue(target, true);
            string transfer = (await f.Call("openWrite", new { grantId = grant })).GetProperty("transferId").GetString()!;
            await f.Call("finishWrite", new { transferId = transfer, commit = false });
            f.Clock.Now = f.Clock.Now.AddMinutes(6);
        }
        Assert.AreEqual("old", File.ReadAllText(target));
        Assert.AreEqual(1, Directory.GetFiles(f.Root).Length);
        Assert.AreEqual(0, f.Leases);
    }

    [TestMethod]
    public async Task LateCommitReceiptsSurviveNewGrantAdmission()
    {
        await using var f = new Fixture();
        string target = Path.Combine(f.Root, "late.csv");
        string source = Path.Combine(f.Root, "source.csv");
        File.WriteAllText(source, "x");
        string exportGrant = await f.Issue(target, true);
        string importGrant = await f.Issue(source, false);
        string transfer = (await f.Call("openWrite", new { grantId = exportGrant })).GetProperty("transferId").GetString()!;
        string reservation = (await f.Call("reserveImport", new { grantId = importGrant, token = "plan" })).GetProperty("reservationId").GetString()!;
        f.Clock.Now = f.Clock.Now.AddMinutes(6);
        JsonElement written = await f.Call("finishWrite", new { transferId = transfer, commit = true });
        JsonElement consumed = await f.Call("settleImport", new { reservationId = reservation, outcome = "consumed" });
        await f.Issue(Path.Combine(f.Root, "next.csv"), true);
        File.WriteAllText(target, "subsequent edit");
        Assert.IsTrue(JsonElement.DeepEquals(written, await f.Call("finishWrite", new { transferId = transfer, commit = true })));
        Assert.IsTrue(JsonElement.DeepEquals(consumed, await f.Call("settleImport", new { reservationId = reservation, outcome = "consumed" })));
        Assert.AreEqual("subsequent edit", File.ReadAllText(target));
        Assert.AreEqual(0, f.Leases);
    }
    [TestMethod]
    public async Task ExpiredGrantKeepsStructuredErrorAcrossActualNativeCallback()
    {
        await using var f = new Fixture();
        string grant = await f.Issue(Path.Combine(f.Root, "private-path-marker.csv"), true);
        f.Clock.Now = f.Clock.Now.AddMinutes(6);
        var transport = new FilePeer();
        await using var client = new JsonRpcClient(transport);
        client.RegisterHostFileHandler(f.Broker);
        await transport.In.Writer.WriteAsync(JsonSerializer.SerializeToElement(new
        { jsonrpc = "2.0", id = "host-file:expired-grant", method = "host.file.describe", @params = new { grantId = grant } }));
        JsonElement reply = await transport.Out.Reader.ReadAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(2));
        Assert.AreEqual("host-file:expired-grant", reply.GetProperty("id").GetString());
        JsonElement error = reply.GetProperty("error");
        Assert.AreEqual(-32050, error.GetProperty("code").GetInt32());
        Assert.AreEqual("path_grant_error", error.GetProperty("data").GetProperty("kind").GetString());
        Assert.IsFalse(reply.GetRawText().Contains("private-path-marker", StringComparison.Ordinal));
        Assert.IsFalse(reply.GetRawText().Contains(f.Root, StringComparison.Ordinal));
        Assert.AreEqual(0, f.Leases);
    }

    [TestMethod]
    public async Task PluginOwnerGateRejectsFinalReplaceAndImportPreviewDoesNotConsumeItsSource()
    {
        await using var f = new Fixture();
        string path = Path.Combine(f.Root, "owner.txt"); File.WriteAllText(path, "old");
        bool current = true;
        var descriptor = await f.Broker.IssueAsync(path, true, "host-run", CancellationToken.None,
            ownerCommit: action => { if (!current) return false; action(); return true; });
        string id = descriptor.GetProperty("grantId").GetString()!;
        await Assert.ThrowsAsync<InvalidOperationException>(() => f.Call("openWrite", new { grantId = id }));
        string transfer = (await f.Call("openWrite", new { grantId = id, runId = "host-run" })).GetProperty("transferId").GetString()!;
        await f.Call("write", new { transferId = transfer, offset = 0, base64 = Convert.ToBase64String(Encoding.UTF8.GetBytes("new")) });
        current = false;
        await Assert.ThrowsAsync<InvalidOperationException>(() => f.Call("finishWrite", new { transferId = transfer, commit = true }));
        Assert.AreEqual("old", File.ReadAllText(path)); Assert.AreEqual(0, f.Leases);
        current = true;
        var source = await f.Broker.IssueAsync(path, false, "import-run", CancellationToken.None, purpose: "import", byteLimit: 32L * 1024 * 1024);
        string sourceId = source.GetProperty("grantId").GetString()!;
        string reading = (await f.Call("openRead", new { grantId = sourceId, runId = "import-run" })).GetProperty("transferId").GetString()!;
        await f.Call("read", new { transferId = reading, maxBytes = 1024 }); await f.Call("read", new { transferId = reading, maxBytes = 1024 });
        await f.Call("closeRead", new { transferId = reading });
        string reservation = (await f.Call("reservePluginImport", new { grantId = sourceId, runId = "import-run", token = "plan" })).GetProperty("reservationId").GetString()!;
        await f.Call("settleImport", new { reservationId = reservation, outcome = "consumed" });
        await Assert.ThrowsAsync<InvalidOperationException>(() => f.Call("openRead", new { grantId = sourceId, runId = "import-run" }));
    }

    [TestMethod]
    public async Task PluginAuthorizationNeverWaitsUnderBrokerGateAndClosedOwnerCannotIssue()
    {
        await using var f = new Fixture();
        string path = Path.Combine(f.Root, "auth.txt"); File.WriteAllText(path, "value");
        int calls = 0;
        async Task Authorize(CancellationToken token) { calls++; await f.Broker.RevokeRunAsync("other-run"); token.ThrowIfCancellationRequested(); }
        var grant = await f.Broker.IssueAsync(path, false, "run", CancellationToken.None, authorize: Authorize);
        await f.Call("openRead", new { grantId = grant.GetProperty("grantId").GetString(), runId = "run" }).WaitAsync(TimeSpan.FromSeconds(2));
        Assert.AreEqual(2, calls);
        await Assert.ThrowsAsync<InvalidOperationException>(() => f.Broker.IssueAsync(path, false, "closed-run", CancellationToken.None, ownerCommit: _ => false));
        await f.Broker.RevokeRunAsync("run"); Assert.AreEqual(0, f.Leases);
    }

    private sealed class FilePeer : IJsonLineTransport
    {
        internal readonly Channel<JsonElement> In = Channel.CreateUnbounded<JsonElement>();
        internal readonly Channel<JsonElement> Out = Channel.CreateUnbounded<JsonElement>();
        public async Task<JsonElement?> ReadAsync(CancellationToken token)
            => await In.Reader.WaitToReadAsync(token) ? await In.Reader.ReadAsync(token) : null;
        public Task WriteAsync(string line, CancellationToken token)
            => Out.Writer.WriteAsync(JsonDocument.Parse(line).RootElement.Clone(), token).AsTask();
        public ValueTask DisposeAsync() { In.Writer.TryComplete(); return ValueTask.CompletedTask; }
    }

    private sealed class Clock : TimeProvider
    {
        internal DateTimeOffset Now = DateTimeOffset.UtcNow;
        public override DateTimeOffset GetUtcNow() => Now;
    }

    private sealed class Fixture : IAsyncDisposable
    {
        internal readonly string Root = Path.Combine(Path.GetTempPath(), "vibetable-file-test-" + Guid.NewGuid().ToString("N"));
        internal readonly CancellationTokenSource Epoch = new();
        internal readonly Clock Clock = new();
        internal readonly HostSessionFileBroker Broker;
        internal int Leases;
        internal bool ExpectDrainFailure;
        internal Fixture(bool shortDrain = false)
        {
            Directory.CreateDirectory(Root);
            Broker = new HostSessionFileBroker(() =>
            {
                Epoch.Token.ThrowIfCancellationRequested();
                Interlocked.Increment(ref Leases);
                return new WorkspaceRequestEpochLease(new WorkspaceWireScope
                { Scope = "workspace", WorkspaceId = Guid.NewGuid(), SessionEpoch = 1, OperationId = Guid.NewGuid(), Sequence = 1 },
                    Epoch.Token, () => Interlocked.Decrement(ref Leases));
            }, action => { Epoch.Token.ThrowIfCancellationRequested(); action(); }, Clock,
                shortDrain ? TimeSpan.FromMilliseconds(50) : null);
        }
        internal async Task<string> Issue(string path, bool write)
            => (await Broker.IssueAsync(path, write, null, CancellationToken.None)).GetProperty("grantId").GetString()!;
        internal Task<JsonElement> Call(string action, object parameters)
            => Broker.HandleAsync(action, JsonSerializer.SerializeToElement(parameters), CancellationToken.None);
        public async ValueTask DisposeAsync()
        {
            Broker.Retire();
            try { await Broker.DrainCompletion.WaitAsync(TimeSpan.FromSeconds(2)); }
            catch (TimeoutException) when (ExpectDrainFailure) { }
            Epoch.Dispose();
            Directory.Delete(Root, recursive: true);
        }
    }
}
