using System.Collections.Concurrent;
using System.IO;
using System.Text;
using System.Text.Json;
using VibeTable.Contracts;
using VibeTable.Workspace.Diff;

namespace VibeTable.Desktop.Services;

internal sealed class WorkspaceDocumentDiffCoordinator
{
    public const string HistoricalFileName = "historical.content";
    public const string EffectiveFileName = "effective.content";

    private readonly IWorkspaceHostEpochLeaseSource _epochLeaseSource;
    private readonly IDocumentDiffEngine _engine;
    private readonly DocumentDiffArtifactBroker _artifacts;
    private readonly string? _workerExecutablePath;
    private readonly bool _canExportComparisonArtifact;
    private readonly bool _retainContext;
    private readonly SemaphoreSlim _readAssertionGate = new(1, 1);
    private readonly ConcurrentDictionary<Guid, ReadySession> _sessions = [];
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    internal const int MaxPageBytes = 64 * 1024;
    /// <summary>Changes per export page; independent of the renderer's cursors and page size.</summary>
    internal const int ExportPageSize = 200;
    private static readonly TimeSpan ExportBudget = TimeSpan.FromMinutes(5);

    public WorkspaceDocumentDiffCoordinator(
        IWorkspaceHostEpochLeaseSource epochLeaseSource,
        IDocumentDiffEngine engine,
        DocumentDiffArtifactBroker artifacts, string? workerExecutablePath = null,
        bool canExportComparisonArtifact = false, bool retainContext = false)
    {
        _epochLeaseSource = epochLeaseSource
            ?? throw new ArgumentNullException(nameof(epochLeaseSource));
        _engine = engine ?? throw new ArgumentNullException(nameof(engine));
        _artifacts = artifacts ?? throw new ArgumentNullException(nameof(artifacts));
        _workerExecutablePath = workerExecutablePath;
        _canExportComparisonArtifact = canExportComparisonArtifact;
        _retainContext = retainContext;
        _artifacts.SessionClosed += id => _sessions.TryRemove(id, out _);
    }

    internal sealed record RevisionUse(Guid DocumentId, Guid HistoricalId, Guid EffectiveId,
        WorkspaceDocumentOsAdapter.RevisionCopyFormat Format, WorkspaceDocumentOsAdapter.RevisionExport? Export);

    private sealed record PreparedCopy(Guid SessionId, MaterializedDiffPair Pair,
        WorkspaceDocumentOsAdapter.RevisionExport? Export);

    private WorkspaceRequestEpochLease CaptureRevisionLease(WorkspaceDocumentBinding binding)
    {
        if (!_epochLeaseSource.TryCaptureHost(binding.WorkspaceId, binding.SessionEpoch, Guid.NewGuid(),
                out var lease) || lease is null)
            throw new DocumentFileOperationException("工作区会话已切换。", "DOCUMENT_SESSION_STALE");
        return lease;
    }

    private async Task<PreparedCopy> PrepareCopyAsync(WorkspaceDocumentBinding binding,
        RevisionUse item, WorkspaceRequestEpochLease lease, CancellationToken token)
    {
        using var artifacts = _artifacts.CreateOperation(lease.Scope.OperationId, binding.WorkspaceId, binding.SessionEpoch);
        var pair = await MaterializeAsync(binding, item.DocumentId, item.HistoricalId, item.EffectiveId,
            artifacts.InputDirectory, lease, historicalOnly: true, token).ConfigureAwait(false);
        string extension = item.Format.ExtensionFor(pair.HistoricalMimeType);
        item.Export?.Plan(pair.HistoricalLabel, extension);

        // Both fixed and following references open the requested immutable object, never local edits.
        artifacts.PrepareArtifact(DocumentDiffArtifactKind.RevisionCopy, $"revision.{item.HistoricalId:N}{extension}");
        await using var inputs = await artifacts.OpenVerifiedInputsAsync(
            pair.HistoricalContentHash, pair.EffectiveContentHash, token).ConfigureAwait(false);
        if (await AssertPairAsync(binding, pair, lease, token).ConfigureAwait(false) is not null)
            throw RevisionUnavailable();
        inputs.ConfirmSourceStable();
        Guid sessionId = Guid.NewGuid();
        artifacts.Complete(sessionId);
        return new PreparedCopy(sessionId, pair, item.Export);
    }

    internal async Task UseRevisionsAsync(WorkspaceDocumentBinding binding, IReadOnlyList<RevisionUse> items,
        Action reauthorize, Action<string> open, Func<CancellationToken, Task>? recheckPins = null)
    {
        bool opening = items.Count == 1 && items[0].Export is null;
        if (items.Count == 0 || (!opening && items.Any(item => item.Export is null)))
            throw new ArgumentException("Expected one open or a nonempty export.", nameof(items));

        using var lease = CaptureRevisionLease(binding);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(lease.CancellationToken);
        timeout.CancelAfter(opening ? TimeSpan.FromSeconds(30) : ExportBudget);
        var token = timeout.Token;
        var prepared = new List<PreparedCopy>();
        bool keepForShell = false;
        try
        {
            var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var item in items)
            {
                reauthorize();
                // Each materialization needs an independent gateway operation id and path grant.
                using var additional = prepared.Count == 0 ? null : CaptureRevisionLease(binding);
                prepared.Add(await PrepareCopyAsync(binding, item, additional ?? lease, token).ConfigureAwait(false));
                if (item.Export?.FileName is { } name && !names.Add(name))
                    throw new DocumentFileOperationException("固定版副本重名。", "DOCUMENT_EXPORT_DUPLICATE");
            }

            // Check the entire set before touching the chosen directory. Keep long copies
            // outside the epoch lock. No final name becomes visible until all copies are staged.
            foreach (var copy in prepared)
            {
                if (copy.Export is not { } export) continue;
                reauthorize();
                await using var source = _artifacts.OpenRead(copy.SessionId, binding.WorkspaceId,
                    binding.SessionEpoch, DocumentDiffArtifactKind.RevisionCopy);
                await export.StageAsync(source.Stream, token).ConfigureAwait(false);
            }
            foreach (var copy in prepared) copy.Export?.CheckPlannedDestination();
            foreach (var copy in prepared)
            {
                if (copy.Export is not null &&
                    await AssertPairAsync(binding, copy.Pair, lease, token).ConfigureAwait(false) is not null)
                    throw RevisionUnavailable();
                // A record can be repinned while an earlier file is handed off,
                // without changing the current revision of either document.
                if (recheckPins is not null) await recheckPins(token).ConfigureAwait(false);
                if (!_epochLeaseSource.TryUseCurrent(lease, () =>
                    !token.IsCancellationRequested && _artifacts.TryOpenRevision(copy.SessionId, path =>
                    {
                        reauthorize();
                        if (copy.Export is null) open(path);
                        else copy.Export.Commit();
                    })))
                    throw RevisionUnavailable();
            }
            keepForShell = opening;
        }
        catch (Exception error) when (error is DocumentDiffSidecarException or DocumentDiffArtifactStaleException
            or DocumentDiffArtifactUnavailableException or IOException or UnauthorizedAccessException or JsonException or OperationCanceledException
            or TimeoutException or System.Net.Http.HttpRequestException or System.ComponentModel.Win32Exception)
        {
            throw RevisionUnavailable();
        }
        finally
        {
            if (!keepForShell)
                foreach (var copy in prepared) _artifacts.CloseSession(copy.SessionId);
        }
    }

    private static DocumentFileOperationException RevisionUnavailable()
        => new("无法打开引用的文件版本。", "DOCUMENT_REVISION_UNAVAILABLE");

    public Task<DocumentDiffSessionResult> CompareAsync(
        WorkspaceDocumentBinding binding,
        DocumentCapabilityDescriptor descriptor,
        string entryHandle,
        string historicalRevisionId,
        string expectedEffectiveRevisionId,
        CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(descriptor);
        return CompareAsync(binding, descriptor.DocumentId, descriptor.RelativePath, descriptor.EffectiveRevisionId,
            entryHandle, historicalRevisionId, expectedEffectiveRevisionId, cancellationToken);
    }

    internal async Task<DocumentDiffSessionResult> CompareAsync(WorkspaceDocumentBinding binding, Guid documentId,
        string relativePath, Guid? currentEffectiveId, string entryHandle, string historicalRevisionId,
        string expectedEffectiveRevisionId, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(binding);
        ArgumentException.ThrowIfNullOrWhiteSpace(entryHandle);
        if (!Guid.TryParse(historicalRevisionId, out Guid historicalId) ||
            historicalId == Guid.Empty ||
            !Guid.TryParse(expectedEffectiveRevisionId, out Guid expectedId) ||
            expectedId == Guid.Empty ||
            currentEffectiveId != expectedId)
        {
            return Failure(
                entryHandle,
                historicalRevisionId,
                expectedEffectiveRevisionId,
                "stale");
        }

        Guid operationId = Guid.NewGuid();
        if (!_epochLeaseSource.TryCaptureHost(
                binding.WorkspaceId,
                binding.SessionEpoch,
                operationId,
                out WorkspaceRequestEpochLease? lease) ||
            lease is null)
        {
            return Failure(
                entryHandle,
                historicalRevisionId,
                expectedEffectiveRevisionId,
                "stale");
        }

        using (lease)
        using (var linkedCancellation = CancellationTokenSource.CreateLinkedTokenSource(
                   cancellationToken,
                   lease.CancellationToken))
        {
            linkedCancellation.CancelAfter(TimeSpan.FromSeconds(30));
            try
            {
                using DocumentDiffArtifactOperation artifacts = _artifacts.CreateOperation(
                    operationId,
                    binding.WorkspaceId,
                    binding.SessionEpoch);
                MaterializedDiffPair pair = await MaterializeAsync(
                    binding,
                    documentId,
                    historicalId,
                    expectedId,
                    artifacts.InputDirectory,
                    lease,
                    historicalOnly: false,
                    linkedCancellation.Token).ConfigureAwait(false);
                await using DocumentDiffVerifiedInputLease inputs =
                    await artifacts.OpenVerifiedInputsAsync(
                    pair.HistoricalContentHash,
                    pair.EffectiveContentHash,
                    linkedCancellation.Token).ConfigureAwait(false);
                if (!_epochLeaseSource.IsCurrent(lease))
                    return Failure(entryHandle, historicalRevisionId,
                        expectedEffectiveRevisionId, "stale");

                string indexPath = artifacts.PrepareArtifact(DocumentDiffArtifactKind.ChangeIndex, "changes.jsonl");
                DocumentDiffDetails? workerDetails = null;
                long[]? workerOffsets = null;
                if (_workerExecutablePath is not null && (Path.GetExtension(relativePath)
                        .Equals(".docx", StringComparison.OrdinalIgnoreCase) ||
                        pair.EffectiveMimeType == "application/vnd.openxmlformats-officedocument.wordprocessingml.document"))
                    (workerDetails, workerOffsets) = await CompareDocxAsync(artifacts, indexPath,
                        linkedCancellation.Token).ConfigureAwait(false);
                DocumentDiffOutcome outcome = workerDetails is not null
                    ? DocumentDiffOutcome.Changed with { Details = workerDetails }
                    : await _engine.CompareAsync(
                    new DocumentDiffRequest(
                        ContentSource(
                            relativePath,
                            pair.HistoricalMimeType,
                            artifacts.HistoricalInputPath),
                        ContentSource(
                            relativePath,
                            pair.EffectiveMimeType,
                            artifacts.EffectiveInputPath)),
                    linkedCancellation.Token).ConfigureAwait(false);
                if (outcome.Kind == DocumentDiffOutcomeKind.Failure)
                {
                    return Failure(
                        entryHandle,
                        historicalRevisionId,
                        expectedEffectiveRevisionId,
                        outcome.Failure == DocumentDiffFailureKind.Cancelled
                            ? !_epochLeaseSource.IsCurrent(lease) ? "stale"
                                : cancellationToken.IsCancellationRequested ? "cancelled" : "timeout"
                            : FailureName(outcome.Failure));
                }

                DocumentDiffSessionResult? assertionFailure = await AssertPairAsync(
                    binding, pair, lease, linkedCancellation.Token).ConfigureAwait(false);
                if (assertionFailure is not null)
                    return assertionFailure;
                inputs.ConfirmSourceStable();
                DocumentDiffDetails details = outcome.Details ?? ShallowDetails(outcome,
                    relativePath, pair.EffectiveMimeType);
                var offsets = new List<long>();
                if (workerOffsets is not null) offsets.AddRange(workerOffsets);
                if (workerOffsets is null)
                await using (var index = new FileStream(indexPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    foreach (DocumentDiffChange change in details.Changes)
                    {
                        linkedCancellation.Token.ThrowIfCancellationRequested();
                        byte[] line = DocumentDiffChangeIndex.Serialize(change);
                        if (line.Length + 1 > MaxPageBytes - 1024) throw new JsonException("Diff change exceeds page budget.");
                        offsets.Add(index.Position);
                        await index.WriteAsync(line, linkedCancellation.Token).ConfigureAwait(false);
                        await index.WriteAsync("\n"u8.ToArray(), linkedCancellation.Token).ConfigureAwait(false);
                    }
                }
                // Recheck after writing the derived index; a ready session must still be current.
                assertionFailure = await AssertPairAsync(binding, pair, lease, linkedCancellation.Token).ConfigureAwait(false);
                if (assertionFailure is not null) return assertionFailure;
                linkedCancellation.Token.ThrowIfCancellationRequested();
                Guid sessionId = Guid.NewGuid();
                var session = CreateSession(sessionId, entryHandle, historicalId, expectedId, details,
                    _canExportComparisonArtifact);
                var ready = new ReadySession(binding.WorkspaceId, binding.SessionEpoch, documentId,
                    pair, offsets.ToArray(), relativePath, session,
                    _retainContext ? details.Changes.Select((change, index) => (change.ChangeId, index))
                        .ToDictionary(item => item.ChangeId, item => item.index) : null);
                _sessions[sessionId] = ready;
                try
                {
                    if (_retainContext) artifacts.PinContextInputs(workerDetails is not null);
                    artifacts.Complete(sessionId);
                }
                catch { _sessions.TryRemove(sessionId, out _); throw; }
                if (!_sessions.ContainsKey(sessionId) || !_epochLeaseSource.IsCurrent(lease) || linkedCancellation.IsCancellationRequested)
                {
                    // We just published this artifact. A close racing Complete may already have revoked its metadata.
                    _artifacts.CloseSession(sessionId);
                    return Failure(entryHandle, historicalRevisionId, expectedEffectiveRevisionId, "stale");
                }
                return DocumentDiffSessionResult.Ready(session);
            }
            catch (OperationCanceledException)
            {
                string failure = _epochLeaseSource.IsCurrent(lease)
                    ? cancellationToken.IsCancellationRequested ? "cancelled" : "timeout"
                    : "stale";
                return Failure(entryHandle, historicalRevisionId,
                    expectedEffectiveRevisionId, failure);
            }
            catch (TimeoutException)
            {
                return Failure(entryHandle, historicalRevisionId, expectedEffectiveRevisionId, "timeout");
            }
            catch (DocumentDiffSidecarException exception)
            {
                return Failure(entryHandle, historicalRevisionId,
                    expectedEffectiveRevisionId, exception.Failure);
            }
            catch (DocumentDiffArtifactStaleException)
            {
                return Failure(entryHandle, historicalRevisionId,
                    expectedEffectiveRevisionId, "stale");
            }
            catch (Exception exception) when (
                exception is IOException or UnauthorizedAccessException or JsonException)
            {
                return Failure(entryHandle, historicalRevisionId,
                    expectedEffectiveRevisionId, "io");
            }
        }
    }

    public async Task<DocumentDiffChangePageResult> ReadPageAsync(
        WorkspaceDocumentBinding binding, DocumentDiffChangePageRequest request,
        CancellationToken cancellationToken)
    {
        if (!_sessions.TryGetValue(request.SessionId, out ReadySession? session))
            return DocumentDiffChangePageResult.Failed(DocumentDiffPageFailure.SessionExpired);
        if (session.WorkspaceId != binding.WorkspaceId || session.SessionEpoch != binding.SessionEpoch ||
            !_epochLeaseSource.TryCaptureHost(binding.WorkspaceId, binding.SessionEpoch,
                Guid.NewGuid(), out WorkspaceRequestEpochLease? lease) || lease is null)
        {
            CloseSession(request.SessionId);
            return DocumentDiffChangePageResult.Failed(DocumentDiffPageFailure.Stale);
        }
        using (lease)
        using (var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, lease.CancellationToken))
        {
            linked.CancelAfter(TimeSpan.FromSeconds(30));
            try
            {
                int start = 0;
                if (request.Cursor is not null && !session.Cursors.TryGetValue(request.Cursor, out start))
                    return DocumentDiffChangePageResult.Failed(DocumentDiffPageFailure.InvalidCursor);
                await using DocumentDiffArtifactReadLease artifact = _artifacts.OpenRead(request.SessionId,
                    binding.WorkspaceId, binding.SessionEpoch, DocumentDiffArtifactKind.ChangeIndex);
                DocumentDiffSessionResult? stale = await AssertPageCurrentAsync(binding, session, lease, linked.Token)
                    .ConfigureAwait(false);
                if (stale is not null) return InvalidatePage(request.SessionId);
                List<DocumentDiffChange> changes = await ReadIndexPageAsync(
                    artifact.Stream, session.Offsets, start, request.Limit, linked.Token).ConfigureAwait(false);
                stale = await AssertPageCurrentAsync(binding, session, lease, linked.Token).ConfigureAwait(false);
                if (stale is not null || !_sessions.ContainsKey(request.SessionId))
                    return InvalidatePage(request.SessionId);
                int next = start + changes.Count;
                string? cursor = next < session.Offsets.Length
                    ? session.CursorNames.GetOrAdd(next, _ => Guid.NewGuid().ToString("D")) : null;
                if (cursor is not null) session.Cursors[cursor] = next;
                return DocumentDiffChangePageResult.Ready(request, request.SessionId, changes, cursor);
            }
            catch (DocumentDiffArtifactUnavailableException)
            {
                CloseSession(request.SessionId);
                return DocumentDiffChangePageResult.Failed(DocumentDiffPageFailure.SessionExpired);
            }
            catch (OperationCanceledException)
            {
                CloseSession(request.SessionId);
                return DocumentDiffChangePageResult.Failed(_epochLeaseSource.IsCurrent(lease)
                    ? cancellationToken.IsCancellationRequested ? DocumentDiffPageFailure.Cancelled
                        : DocumentDiffPageFailure.Timeout : DocumentDiffPageFailure.Stale);
            }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or JsonException)
            {
                CloseSession(request.SessionId);
                throw;
            }
        }
    }

    internal async Task AssertSessionCurrentAsync(WorkspaceDocumentBinding binding, Guid sessionId, CancellationToken token)
    {
        if (!_sessions.TryGetValue(sessionId, out var session) || session.WorkspaceId != binding.WorkspaceId ||
            session.SessionEpoch != binding.SessionEpoch ||
            !_epochLeaseSource.TryCaptureHost(binding.WorkspaceId, binding.SessionEpoch, Guid.NewGuid(), out var lease) ||
            lease is null) throw new DocumentDiffArtifactUnavailableException();
        using (lease)
        using (var linked = CancellationTokenSource.CreateLinkedTokenSource(token, lease.CancellationToken))
        {
            if (await AssertPageCurrentAsync(binding, session, lease, linked.Token).ConfigureAwait(false) is not null ||
                !HasSession(sessionId)) throw new DocumentDiffArtifactUnavailableException();
        }
    }

    internal async Task<object> ReadChangeContextAsync(WorkspaceDocumentBinding binding, Guid sessionId,
        Guid changeId, bool before, int maxCharacters, CancellationToken cancellationToken)
    {
        if (!_sessions.TryGetValue(sessionId, out var session) || session.WorkspaceId != binding.WorkspaceId ||
            session.SessionEpoch != binding.SessionEpoch || session.ChangeOffsets is null ||
            !_epochLeaseSource.TryCaptureHost(binding.WorkspaceId, binding.SessionEpoch, Guid.NewGuid(), out var lease) ||
            lease is null) throw new DocumentDiffArtifactUnavailableException();
        using (lease)
        using (var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, lease.CancellationToken))
        {
            var token = linked.Token;
            async Task RequireCurrentAsync()
            {
                if (await AssertPageCurrentAsync(binding, session, lease, token).ConfigureAwait(false) is not null ||
                    !HasSession(sessionId)) throw new DocumentDiffArtifactUnavailableException();
                token.ThrowIfCancellationRequested();
            }

            await RequireCurrentAsync().ConfigureAwait(false);
            if (!session.ChangeOffsets.TryGetValue(changeId, out int offset))
                throw new ArgumentException("Unknown session change.", nameof(changeId));
            await using var index = _artifacts.OpenRead(sessionId, binding.WorkspaceId, binding.SessionEpoch,
                DocumentDiffArtifactKind.ChangeIndex);
            var changes = await ReadIndexPageAsync(index.Stream, session.Offsets, offset, 1, token).ConfigureAwait(false);
            if (changes is not [var change] || change.ChangeId != changeId) throw new JsonException("Invalid change offset.");
            await using var input = _artifacts.OpenContextRead(sessionId, binding.WorkspaceId, binding.SessionEpoch, before);
            var source = new DocumentContentSource(Path.GetFileName(session.RelativePath),
                before ? session.Pair.HistoricalMimeType : session.Pair.EffectiveMimeType, input.Stream.Length,
                _ => ValueTask.FromResult(input.Stream));
            var context = await VibeTable.DocumentDiff.OpenXml.OpenXmlDocumentDiffEngine.ReadChangeContextAsync(
                session.Session.Format, change, before, source, maxCharacters, token).ConfigureAwait(false);
            await RequireCurrentAsync().ConfigureAwait(false);
            var lineContext = change.SourceContext;
            var anchor = before ? lineContext?.Before : lineContext?.After;
            var sourceRange = session.Session.Format == DocumentDiffFormat.Text && lineContext?.Kind == DocumentDiffSourceKind.Lines &&
                anchor?.Location.ParagraphIndex is int startLine ? new { startLine, anchor.LineCount } : null;
            return new { sessionId, changeId, side = before ? "before" : "after", session.DocumentId,
                revisionId = before ? session.Pair.HistoricalRevisionId : session.Pair.EffectiveRevisionId,
                context.Location, sourceRange, context.Status, context.Text, context.Truncated, context.Reason };
        }
    }

    private static async Task<List<DocumentDiffChange>> ReadIndexPageAsync(
        Stream stream, long[] offsets, int start, int limit, CancellationToken token)
    {
        var changes = new List<DocumentDiffChange>();
        if (start >= offsets.Length) return changes;
        stream.Position = offsets[start];
        using var reader = new StreamReader(stream, Encoding.UTF8, leaveOpen: true);
        int bytes = 0;
        while (start + changes.Count < offsets.Length && changes.Count < limit)
        {
            string line = await reader.ReadLineAsync(token).ConfigureAwait(false)
                ?? throw new JsonException("Incomplete change index.");
            int size = Encoding.UTF8.GetByteCount(line);
            if (bytes + size > MaxPageBytes - 1024 && changes.Count > 0) break;
            bytes += size;
            changes.Add(DocumentDiffChangeIndex.Deserialize(line));
        }
        return changes;
    }

    private async Task<DocumentDiffSessionResult?> AssertPageCurrentAsync(WorkspaceDocumentBinding binding,
        ReadySession session, WorkspaceRequestEpochLease lease, CancellationToken token)
    {
        // The gateway orders arrivals, but concurrent reads can reach it in the opposite
        // order to their sequence allocation. Serialize only the revision checks.
        await _readAssertionGate.WaitAsync(token).ConfigureAwait(false);
        try
        {
            return await AssertPairAsync(binding, session.Pair, lease, token).ConfigureAwait(false);
        }
        finally { _readAssertionGate.Release(); }
    }

    private DocumentDiffChangePageResult InvalidatePage(Guid sessionId)
    {
        CloseSession(sessionId);
        return DocumentDiffChangePageResult.Failed(DocumentDiffPageFailure.Stale);
    }

    public void CloseSession(Guid sessionId)
    {
        // UI and plugin coordinators share a broker, but only the issuing coordinator owns the session.
        if (_sessions.ContainsKey(sessionId)) _artifacts.CloseSession(sessionId);
    }

    public bool HasSession(Guid sessionId)
        => _sessions.ContainsKey(sessionId) && _artifacts.TryUseSession(sessionId, () => true);

    public async Task<DocumentDiffExportResult> ExportAsync(
        WorkspaceDocumentBinding binding, DocumentDiffExportRequest request, string directory,
        CancellationToken cancellationToken)
    {
        DocumentDiffExportResult Fail(string reason)
            => DocumentDiffExportResult.Failed(request.SessionId, request.Format, reason);

        if (!_sessions.TryGetValue(request.SessionId, out ReadySession? session))
            return Fail("sessionExpired");
        if (session.WorkspaceId != binding.WorkspaceId || session.SessionEpoch != binding.SessionEpoch ||
            !_epochLeaseSource.TryCaptureHost(binding.WorkspaceId, binding.SessionEpoch,
                Guid.NewGuid(), out WorkspaceRequestEpochLease? lease) || lease is null)
            return Fail("stale");

        using (lease)
        using (var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, lease.CancellationToken))
        {
            linked.CancelAfter(ExportBudget);
            CancellationToken token = linked.Token;
            string temporary = Path.Combine(directory, $".vibetable-diff-report-{Guid.NewGuid():N}.tmp");
            bool temporaryCreated = false;
            try
            {
                await using DocumentDiffArtifactReadLease artifact = _artifacts.OpenRead(request.SessionId,
                    binding.WorkspaceId, binding.SessionEpoch, DocumentDiffArtifactKind.ChangeIndex);
                if (await AssertPageCurrentAsync(binding, session, lease, token).ConfigureAwait(false) is not null)
                    return Invalidate();

                DateTimeOffset exportedAt = DateTimeOffset.UtcNow;
                int count = 0;
                int pages = 0;
                var seen = new HashSet<Guid>();
                await using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write,
                    FileShare.None, 64 * 1024, FileOptions.Asynchronous))
                {
                    temporaryCreated = true;
                    using IDocumentDiffReportSink sink = DocumentDiffReportWriter.Create(request.Format, stream);
                    await sink.WriteHeaderAsync(new DocumentDiffReportHeader(binding.WorkspaceId, binding.SessionEpoch,
                        session.RelativePath, session.Session, exportedAt), token).ConfigureAwait(false);
                    do
                    {
                        token.ThrowIfCancellationRequested();
                        if (!HasSession(request.SessionId)) return Fail("stale");
                        List<DocumentDiffChange> page = await ReadIndexPageAsync(
                            artifact.Stream, session.Offsets, count, ExportPageSize, token).ConfigureAwait(false);
                        foreach (DocumentDiffChange change in page)
                            if (!seen.Add(change.ChangeId)) throw new JsonException("Duplicate change in index.");
                        await sink.WriteChangesAsync(page, token).ConfigureAwait(false);
                        count += page.Count;
                        pages++;
                    }
                    while (count < session.Offsets.Length);

                    int summaryCount = session.Session.Summary.TotalChangeGroups;
                    if (count > summaryCount || (count < summaryCount && !session.Session.Coverage.Truncated))
                        throw new JsonException("Change index does not match the session summary.");
                    await sink.WriteFooterAsync(new DocumentDiffReportFooter(pages, count, Complete: true,
                        session.Session.Coverage.Truncated,
                        session.Session.Coverage.Areas.Any(area => area.Status != DocumentDiffCoverageStatus.Covered)),
                        token).ConfigureAwait(false);
                }
                string fileName = DocumentDiffReportWriter.SuggestFileName(
                    session.RelativePath, session.Session, request.Format, exportedAt);
                string target = Path.Combine(directory, fileName);
                if (await AssertPageCurrentAsync(binding, session, lease, token).ConfigureAwait(false) is not null)
                    return Invalidate();

                bool saved = _epochLeaseSource.TryUseCurrent(lease, () => _artifacts.TryUseSession(request.SessionId, () =>
                {
                    token.ThrowIfCancellationRequested();
                    try { File.Move(temporary, target); }
                    catch (IOException) when (File.Exists(target) || Directory.Exists(target))
                    {
                        throw new DocumentFileOperationException(
                            "目标中存在同名文件，请选择其他文件夹。", "DOCUMENT_EXPORT_CONFLICT");
                    }
                    temporaryCreated = false;
                    return true;
                }));
                if (!saved) return Fail("stale");
                return DocumentDiffExportResult.Saved(request.SessionId, request.Format, fileName, pages, count);
            }
            catch (DocumentDiffArtifactUnavailableException)
            {
                return Fail("sessionExpired");
            }
            catch (OperationCanceledException)
            {
                return Fail(!_epochLeaseSource.IsCurrent(lease) || !HasSession(request.SessionId)
                    ? "stale" : cancellationToken.IsCancellationRequested ? "cancelled" : "timeout");
            }
            finally
            {
                if (temporaryCreated)
                {
                    try { File.Delete(temporary); }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                    {
                        System.Diagnostics.Trace.TraceWarning("Unable to remove temporary document diff report.");
                    }
                }
            }
        }

        DocumentDiffExportResult Invalidate()
        {
            CloseSession(request.SessionId);
            return Fail("stale");
        }
    }

    public void CloseAllSessions()
    {
        foreach (Guid id in _sessions.Keys) CloseSession(id);
    }

    private static DocumentDiffSession CreateSession(Guid id, string handle, Guid historical,
        Guid effective, DocumentDiffDetails details, bool canExportComparisonArtifact)
    {
        int Count(DocumentDiffChangeKind kind) => details.Changes.Count(change => change.Kind == kind);
        var summary = details.Summary ?? new DocumentDiffSummary(details.Changes.Count, details.Changes.Count,
            Count(DocumentDiffChangeKind.Insert), Count(DocumentDiffChangeKind.Delete),
            Count(DocumentDiffChangeKind.Replace), Count(DocumentDiffChangeKind.Move),
            Count(DocumentDiffChangeKind.Format), Count(DocumentDiffChangeKind.Table),
            Count(DocumentDiffChangeKind.Comment), Count(DocumentDiffChangeKind.Other));
        var warnings = details.Warnings.Distinct().ToList();
        if (details.Format == DocumentDiffFormat.Xlsx
            && !warnings.Contains(DocumentDiffWarning.CachedValuesNotRecalculated))
            warnings.Add(DocumentDiffWarning.CachedValuesNotRecalculated);
        if (details.Coverage.Truncated && !warnings.Contains(DocumentDiffWarning.ResultTruncated))
            warnings.Add(DocumentDiffWarning.ResultTruncated);
        if (details.Coverage.Areas.Any(area => area.Status != DocumentDiffCoverageStatus.Covered)
            && !warnings.Contains(DocumentDiffWarning.PartialCoverage))
            warnings.Add(DocumentDiffWarning.PartialCoverage);
        return new DocumentDiffSession(id, handle, historical, effective, details.Format,
            details.Format == DocumentDiffFormat.Xlsx ? DocumentDiffProvider.XlsxBuiltIn : DocumentDiffProvider.BuiltIn,
            DocumentDiffFidelity.Structural, summary, details.Coverage, warnings, false, canExportComparisonArtifact);
    }

    private async Task<(DocumentDiffDetails Details, long[] Offsets)> CompareDocxAsync(
        DocumentDiffArtifactOperation artifacts, string indexPath, CancellationToken cancellationToken)
    {
        if (!File.Exists(_workerExecutablePath)) throw new DocumentDiffSidecarException("providerUnavailable");
        int exit;
        try
        {
            exit = await DocumentDiffWorkerSupervisor.RunAsync(
                new System.Diagnostics.ProcessStartInfo(_workerExecutablePath!), artifacts.OperationDirectory,
                TimeSpan.FromSeconds(30), cancellationToken, compareDocx: true).ConfigureAwait(false);
        }
        catch (DocumentDiffWorkerExitUnknownException)
        {
            artifacts.RetainArtifacts();
            throw;
        }
        if (exit != 0) throw new DocumentDiffSidecarException(exit switch
        {
            2 => "invalidContent", 3 or 4 => "unsupported", _ => "io",
        });
        return await ReadWorkerResultAsync(artifacts.IndexDirectory, indexPath, cancellationToken)
            .ConfigureAwait(false);
    }

    internal static async Task<(DocumentDiffDetails Details, long[] Offsets)> ReadWorkerResultAsync(
        string indexDirectory, string indexPath, CancellationToken cancellationToken)
    {
        try
        {
            string resultPath = Path.Combine(indexDirectory, "result.json");
            foreach (string path in new[] { resultPath, indexPath })
                if ((File.GetAttributes(path) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0)
                    throw new IOException("Unsafe worker result.");
            DocumentDiffWorkerResult result;
            await using (var metadata = new FileStream(resultPath, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                if (metadata.Length > 256 * 1024) throw new JsonException("Oversized worker metadata.");
                result = await JsonSerializer.DeserializeAsync<DocumentDiffWorkerResult>(metadata, JsonOptions,
                    cancellationToken).ConfigureAwait(false) ?? throw new JsonException("Missing worker metadata.");
            }
            if (result.Version != 2 || result.Summary is null || result.Coverage is null || result.Warnings is null ||
                result.Summary.TotalChangeGroups > 20_000 || result.Summary.RawRevisionCount > 500_000)
                throw new JsonException("Invalid worker metadata.");
            var changes = new List<DocumentDiffChange>();
            var offsets = new List<long>();
            var ids = new HashSet<Guid>();
            long position = 0;
            await using (var index = new FileStream(indexPath, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                if (index.Length > 64L * 1024 * 1024) throw new JsonException("Oversized change index.");
                using var reader = new StreamReader(index, new UTF8Encoding(false, true), leaveOpen: true);
                while (await reader.ReadLineAsync(cancellationToken).ConfigureAwait(false) is { } line)
                {
                    int size = Encoding.UTF8.GetByteCount(line) + 1;
                    if (size > MaxPageBytes - 1024 || changes.Count == 20_000)
                        throw new JsonException("Worker change exceeds the page budget.");
                    DocumentDiffChange change = DocumentDiffChangeIndex.Deserialize(line);
                    if (!ids.Add(change.ChangeId)) throw new JsonException("Duplicate worker change.");
                    foreach (DocumentDiffRichSnippet? snippet in new[] { change.Before, change.After })
                        if (snippet is not null && (snippet.Runs.Sum(run => (long)run.Text.Length) > 2048 ||
                            snippet.Runs.Where(run => run.Role == DocumentDiffRichRunRole.Context)
                                .Sum(run => (long)run.Text.Length) > 256))
                            throw new JsonException("Worker snippet exceeds its text budget.");
                    offsets.Add(position);
                    position += size;
                    changes.Add(change);
                }
                if (position != index.Length) throw new JsonException("Invalid change-index framing.");
            }
            int Count(DocumentDiffChangeKind kind) => changes.Count(change => change.Kind == kind);
            DocumentDiffSummary summary = result.Summary;
            if (summary.TotalChangeGroups != changes.Count || summary.Insertions != Count(DocumentDiffChangeKind.Insert) ||
                summary.Deletions != Count(DocumentDiffChangeKind.Delete) || summary.Replacements != Count(DocumentDiffChangeKind.Replace) ||
                summary.Moves != Count(DocumentDiffChangeKind.Move) || summary.FormattingChanges != Count(DocumentDiffChangeKind.Format) ||
                summary.TableChanges != Count(DocumentDiffChangeKind.Table) || summary.CommentChanges != Count(DocumentDiffChangeKind.Comment) ||
                summary.OtherChanges != Count(DocumentDiffChangeKind.Other))
                throw new JsonException("Worker summary does not match its change index.");
            return (new DocumentDiffDetails(DocumentDiffFormat.Docx, changes.AsReadOnly(), result.Coverage)
                { Summary = summary, Warnings = result.Warnings }, offsets.ToArray());
        }
        catch (ArgumentException exception)
        {
            // Includes JSON constructor validation and strict UTF-8 decoding failures.
            throw new JsonException("Invalid Worker result.", exception);
        }
    }

    private static DocumentDiffDetails ShallowDetails(DocumentDiffOutcome outcome, string name, string mime)
    {
        bool identical = outcome.Kind == DocumentDiffOutcomeKind.Identical;
        string extension = Path.GetExtension(name).ToLowerInvariant();
        var format = extension == ".docx" ? DocumentDiffFormat.Docx
            : extension == ".xlsx" ? DocumentDiffFormat.Xlsx
            : DocumentDiffEngine.IsText(new DocumentContentSource(name, mime, null,
                _ => throw new InvalidOperationException())) ? DocumentDiffFormat.Text : DocumentDiffFormat.Binary;
        DocumentDiffChange[] changes = identical ? [] : [new(Guid.NewGuid(), DocumentDiffChangeKind.Other,
            new DocumentDiffLocation(DocumentDiffPart.Body), null, null, DocumentDiffConfidence.Exact)];
        DocumentDiffCoverageArea[] uncovered = format switch
        {
            DocumentDiffFormat.Docx => [DocumentDiffCoverageArea.Structure, DocumentDiffCoverageArea.Formatting,
                DocumentDiffCoverageArea.Tables, DocumentDiffCoverageArea.HeadersFooters, DocumentDiffCoverageArea.Images],
            DocumentDiffFormat.Xlsx => [DocumentDiffCoverageArea.WorksheetValues, DocumentDiffCoverageArea.WorksheetFormulas,
                DocumentDiffCoverageArea.WorksheetStyles, DocumentDiffCoverageArea.WorksheetMerges,
                DocumentDiffCoverageArea.WorksheetVisibility],
            DocumentDiffFormat.Binary => [DocumentDiffCoverageArea.VisibleText],
            _ => [],
        };
        var areas = new List<DocumentDiffCoverageEntry>();
        if (format is DocumentDiffFormat.Text or DocumentDiffFormat.Docx)
            areas.Add(new(DocumentDiffCoverageArea.VisibleText, identical ? DocumentDiffCoverageStatus.Covered
                : DocumentDiffCoverageStatus.NotCovered));
        areas.AddRange(uncovered.Select(area => new DocumentDiffCoverageEntry(area, DocumentDiffCoverageStatus.NotCovered)));
        return new DocumentDiffDetails(format, changes, new DocumentDiffCoverage(areas, truncated: false));
    }

    private sealed record ReadySession(Guid WorkspaceId, ulong SessionEpoch, Guid DocumentId,
        MaterializedDiffPair Pair, long[] Offsets, string RelativePath,
        DocumentDiffSession Session, IReadOnlyDictionary<Guid, int>? ChangeOffsets)
    {
        public ConcurrentDictionary<string, int> Cursors { get; } = new(StringComparer.Ordinal);
        public ConcurrentDictionary<int, string> CursorNames { get; } = [];
    }

    private sealed record MaterializeRequest(
        Guid DocumentId,
        Guid HistoricalRevisionId,
        Guid ExpectedEffectiveRevisionId,
        string PathGrant,
        bool HistoricalOnly);

    private async Task<MaterializedDiffPair> MaterializeAsync(
        WorkspaceDocumentBinding binding,
        Guid documentId,
        Guid historicalRevisionId,
        Guid expectedEffectiveRevisionId,
        string destination,
        WorkspaceRequestEpochLease lease,
        bool historicalOnly,
        CancellationToken cancellationToken)
    {
        string grantId = $"host-path-grant://{Guid.NewGuid():D}";
        JsonElement parameters = JsonSerializer.SerializeToElement(new MaterializeRequest(
            documentId, historicalRevisionId, expectedEffectiveRevisionId, grantId, historicalOnly), JsonOptions);
        WorkspaceV2ForwardResult response = await binding.Gateway.ForwardAsync(
            $"desktop-diff-{lease.Scope.OperationId:N}",
            WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod,
            Wire(lease.Scope),
            parameters,
            new WorkspaceSidecarPathGrant(
                grantId,
                WorkspaceDocumentOsAdapter.MaterializeDiffPairMethod,
                lease.Scope.OperationId,
                "document-diff-materialize",
                destination),
            cancellationToken).ConfigureAwait(false);
        if (response.Error is not null)
            throw SidecarFailure(response.Error.Code);
        JsonElement result = response.Result
            ?? throw new JsonException("Missing materialized diff result.");
        RequireExactProperties(result,
            "documentId",
            "historicalRevisionId",
            "effectiveRevisionId",
            "historicalMimeType",
            "historicalRevisionOrdinal",
            "historicalFormalVersion",
            "effectiveMimeType",
            "historicalContentHash",
            "effectiveContentHash");
        var pair = new MaterializedDiffPair(
            RequiredGuid(result, "documentId"),
            RequiredGuid(result, "historicalRevisionId"),
            RequiredGuid(result, "effectiveRevisionId"),
            HistoricalLabel(result, historicalRevisionId),
            RequiredString(result, "historicalMimeType"),
            RequiredString(result, "effectiveMimeType"),
            RequiredString(result, "historicalContentHash"),
            RequiredString(result, "effectiveContentHash"));
        if (pair.DocumentId != documentId ||
            pair.HistoricalRevisionId != historicalRevisionId ||
            pair.EffectiveRevisionId != expectedEffectiveRevisionId ||
            (historicalRevisionId == expectedEffectiveRevisionId &&
                (pair.HistoricalContentHash != pair.EffectiveContentHash || pair.HistoricalMimeType != pair.EffectiveMimeType)) ||
            !File.Exists(Path.Combine(destination, HistoricalFileName)) ||
            (!historicalOnly && !File.Exists(Path.Combine(destination, EffectiveFileName))))
            throw new JsonException("Materialized diff identity is invalid.");
        return pair;
    }

    private async Task<DocumentDiffSessionResult?> AssertPairAsync(
        WorkspaceDocumentBinding binding,
        MaterializedDiffPair pair,
        WorkspaceRequestEpochLease operationLease,
        CancellationToken cancellationToken)
    {
        Guid documentId = pair.DocumentId;
        Guid historicalRevisionId = pair.HistoricalRevisionId;
        Guid expectedEffectiveRevisionId = pair.EffectiveRevisionId;
        string expectedHistoricalContentHash = pair.HistoricalContentHash;
        string expectedEffectiveContentHash = pair.EffectiveContentHash;
        if (!_epochLeaseSource.TryCaptureHost(
                binding.WorkspaceId,
                binding.SessionEpoch,
                Guid.NewGuid(),
                out WorkspaceRequestEpochLease? assertionLease) ||
            assertionLease is null)
        {
            return DocumentDiffSessionResult.Failed(DocumentDiffSessionFailure.Stale);
        }
        using (assertionLease)
        {
            WorkspaceV2ForwardResult response = await binding.Gateway.ForwardAsync(
                $"desktop-diff-assert-{assertionLease.Scope.OperationId:N}",
                WorkspaceDocumentOsAdapter.AssertEffectiveRevisionMethod,
                Wire(assertionLease.Scope),
                JsonSerializer.SerializeToElement(new
                {
                    documentId = documentId.ToString("D"),
                    historicalRevisionId = historicalRevisionId.ToString("D"),
                    expectedHistoricalContentHash,
                    expectedEffectiveRevisionId =
                        expectedEffectiveRevisionId.ToString("D"),
                    expectedEffectiveContentHash,
                }),
                pathGrant: null,
                cancellationToken).ConfigureAwait(false);
            if (response.Error is not null)
                return DocumentDiffSessionResult.Failed(MapSidecarFailure(response.Error.Code) == "stale"
                    ? DocumentDiffSessionFailure.Stale : DocumentDiffSessionFailure.Io);
            JsonElement result = response.Result
                ?? throw new JsonException("Missing revision assertion result.");
            RequireExactProperties(
                result,
                "documentId",
                "historicalRevisionId",
                "effectiveRevisionId",
                "historicalContentHash",
                "effectiveContentHash",
                "stable");
            if (RequiredGuid(result, "documentId") != documentId ||
                RequiredGuid(result, "historicalRevisionId") != historicalRevisionId ||
                RequiredGuid(result, "effectiveRevisionId") !=
                    expectedEffectiveRevisionId ||
                !string.Equals(
                    RequiredString(result, "historicalContentHash"),
                    expectedHistoricalContentHash,
                    StringComparison.Ordinal) ||
                !string.Equals(
                    RequiredString(result, "effectiveContentHash"),
                    expectedEffectiveContentHash,
                    StringComparison.Ordinal) ||
                result.GetProperty("stable").ValueKind != JsonValueKind.True ||
                !_epochLeaseSource.IsCurrent(operationLease) ||
                !_epochLeaseSource.IsCurrent(assertionLease))
            {
                return DocumentDiffSessionResult.Failed(DocumentDiffSessionFailure.Stale);
            }
            return null;
        }
    }

    private static DocumentContentSource ContentSource(
        string name,
        string mimeType,
        string path)
    {
        var info = new FileInfo(path);
        return new DocumentContentSource(
            name,
            mimeType,
            info.Length,
            _ => ValueTask.FromResult<Stream>(new FileStream(
                path,
                FileMode.Open,
                FileAccess.Read,
                FileShare.Read,
                64 * 1024,
                FileOptions.Asynchronous | FileOptions.SequentialScan)));
    }

    private static JsonElement Wire(WorkspaceWireScope scope)
        => JsonSerializer.SerializeToElement(new
        {
            scope = "workspace",
            workspaceId = scope.WorkspaceId.ToString("D"),
            sessionEpoch = scope.SessionEpoch,
            operationId = scope.OperationId.ToString("D"),
            sequence = scope.Sequence,
        });

    private static void RequireExactProperties(
        JsonElement value,
        params string[] expected)
    {
        if (value.ValueKind != JsonValueKind.Object)
            throw new JsonException("Diff result must be an object.");
        string[] actual = value.EnumerateObject()
            .Select(property => property.Name)
            .Order(StringComparer.Ordinal)
            .ToArray();
        if (!actual.SequenceEqual(
                expected.Order(StringComparer.Ordinal),
                StringComparer.Ordinal))
            throw new JsonException("Diff result shape is invalid.");
    }

    private static string HistoricalLabel(JsonElement result, Guid revision)
    {
        JsonElement ordinal = result.GetProperty("historicalRevisionOrdinal");
        JsonElement formal = result.GetProperty("historicalFormalVersion");
        if (ordinal.ValueKind != JsonValueKind.Number || !ordinal.TryGetUInt64(out ulong number))
            throw new JsonException("Invalid revision ordinal.");
        if (formal.ValueKind == JsonValueKind.Null)
            return number == 0 ? $"rev-{revision:N}" : FormattableString.Invariant($"r{number}");
        if (formal.ValueKind != JsonValueKind.Number || !formal.TryGetUInt64(out ulong version) || version == 0)
            throw new JsonException("Invalid formal version.");
        return FormattableString.Invariant($"V{version}");
    }

    private static Guid RequiredGuid(JsonElement value, string property)
    {
        if (!value.TryGetProperty(property, out JsonElement element) ||
            element.ValueKind != JsonValueKind.String ||
            !Guid.TryParse(element.GetString(), out Guid result) ||
            result == Guid.Empty)
            throw new JsonException($"{property} is invalid.");
        return result;
    }

    private static string RequiredString(JsonElement value, string property)
    {
        if (!value.TryGetProperty(property, out JsonElement element) ||
            element.ValueKind != JsonValueKind.String ||
            string.IsNullOrWhiteSpace(element.GetString()))
            throw new JsonException($"{property} is invalid.");
        return element.GetString()!;
    }

    private static DocumentDiffSidecarException SidecarFailure(string code)
        => new(MapSidecarFailure(code));

    internal static string MapSidecarFailure(string code)
        => code == "filehistory.effective_revision_stale"
            ? "stale"
            : "io";

    private static string FailureName(DocumentDiffFailureKind? failure)
        => failure switch
        {
            DocumentDiffFailureKind.Unsupported => "unsupported",
            DocumentDiffFailureKind.InvalidContent => "invalidContent",
            DocumentDiffFailureKind.Io => "io",
            DocumentDiffFailureKind.Cancelled => "cancelled",
            _ => "io",
        };

    private static DocumentDiffSessionResult Failure(
        string entryHandle,
        string historicalRevisionId,
        string effectiveRevisionId,
        string failure)
        => DocumentDiffSessionResult.Failed(failure switch
        {
            "stale" => DocumentDiffSessionFailure.Stale,
            "cancelled" => DocumentDiffSessionFailure.Cancelled,
            "unsupported" => DocumentDiffSessionFailure.Unsupported,
            "invalidContent" => DocumentDiffSessionFailure.InvalidContent,
            "timeout" => DocumentDiffSessionFailure.Timeout,
            "providerUnavailable" => DocumentDiffSessionFailure.ProviderUnavailable,
            _ => DocumentDiffSessionFailure.Io,
        });

    private sealed record MaterializedDiffPair(
        Guid DocumentId,
        Guid HistoricalRevisionId,
        Guid EffectiveRevisionId,
        string HistoricalLabel,
        string HistoricalMimeType,
        string EffectiveMimeType,
        string HistoricalContentHash,
        string EffectiveContentHash);

    private sealed class DocumentDiffSidecarException(string failure)
        : Exception
    {
        public string Failure { get; } = failure;
    }
}
