using System.Diagnostics;
using System.Text.Json;
using VibeTable.Desktop.Services;
using VibeTable.PreviewHost;
using VibeTable.Infrastructure.Diagnostics;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Threading;

namespace VibeTable.PreviewHost.Tests;

[TestClass]
public sealed class ShellPreviewHandlerResolverTests
{
    private static string PreviewEventName(string line)
    {
        using var document = JsonDocument.Parse(line);
        return document.RootElement.GetProperty("event").GetString()!;
    }

    private static readonly Guid PreviewClsid =
        Guid.Parse("84F66100-FF7C-4FB4-B0C0-02CD7FB668FE");

    [TestMethod]
    public void PreviewResourceDiagnosticsDeferredOutputExcludesSynchronousSinkWork()
    {
        long cpu = 0;
        ulong writes = 0;
        using var listener = new ResourceCostTraceListener(() => { cpu += 100; writes += 10; });
        Trace.Listeners.Add(listener);
        PreviewResourceSample Capture() => new(cpu, new PreviewIoCounters { WriteOperations = writes });
        try
        {
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.HandlerStreamInitializeStarted, Capture);
            cpu += 7; writes += 3; // The measured synthetic initializer, without logging.
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.HandlerStreamInitializeReturned, Capture);
        }
        finally { Trace.Listeners.Remove(listener); }
        string[] cpuEvents = listener.Events.Where(value => value.Contains(".cpuTicks.", StringComparison.Ordinal)).ToArray();
        string[] ioEvents = listener.Events.Where(value => value.StartsWith("preview.host.ioOps.", StringComparison.Ordinal)).ToArray();
        Assert.HasCount(2, cpuEvents);
        Assert.AreEqual(7L, long.Parse(cpuEvents[1].Split(".cpuTicks.")[1]) - long.Parse(cpuEvents[0].Split(".cpuTicks.")[1]),
            "Synchronous resource log writes must not become initializer CPU.");
        Assert.HasCount(2, ioEvents);
        Assert.AreEqual(3UL, ulong.Parse(ioEvents[1].Split(".write.")[1].Split('.')[0])
            - ulong.Parse(ioEvents[0].Split(".write.")[1].Split('.')[0]));
    }

    private sealed class ResourceCostTraceListener(Action charge) : TraceListener
    {
        internal List<string> Events { get; } = [];
        internal List<string> Lines { get; } = [];
        public override void Write(string? message) { }
        public override void WriteLine(string? message)
        {
            if (message is null || !DiagnosticLogLine.IsSafe(message)) return;
            Events.Add(PreviewEventName(message));
            Lines.Add(message);
            charge();
        }
    }

    [TestMethod]
    public void PreviewResourceDiagnosticsPhaseFlushesStayOutsideCapturedIntervalAndKeepSampleTimes()
    {
        long cpu = 0;
        ulong writes = 0;
        var origin = new DateTimeOffset(2000, 1, 1, 0, 0, 0, TimeSpan.Zero);
        var now = origin;
        using var listener = new ResourceCostTraceListener(() => {
            cpu += 100; writes += 10; now = now.AddSeconds(2);
        });
        Trace.Listeners.Add(listener);
        PreviewResourceSample Capture() => new(cpu, new PreviewIoCounters { WriteOperations = writes });
        try
        {
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.HandlerStreamInitializeStarted, Capture,
                () => PreviewHostEntry.TraceEvent("preview.host.phase.HandlerStreamInitializeStarted"), () => now);
            CollectionAssert.AreEqual(new[] { "preview.host.phase.HandlerStreamInitializeStarted" }, listener.Events);
            cpu += 7; writes += 3; now = now.AddSeconds(5);
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.HandlerStreamInitializeReturned, Capture,
                () => PreviewHostEntry.TraceEvent("preview.host.phase.HandlerStreamInitializeReturned"), () => now);
        }
        finally { Trace.Listeners.Remove(listener); }
        Assert.AreEqual("preview.host.phase.HandlerStreamInitializeReturned", listener.Events[1]);
        string[] cpuLines = listener.Lines.Where(line => PreviewEventName(line).Contains(".cpuTicks.", StringComparison.Ordinal)).ToArray();
        Assert.HasCount(2, cpuLines);
        using var begin = JsonDocument.Parse(cpuLines[0]);
        using var end = JsonDocument.Parse(cpuLines[1]);
        Assert.AreEqual(origin.AddSeconds(2), begin.RootElement.GetProperty("timestamp").GetDateTimeOffset());
        Assert.AreEqual(origin.AddSeconds(7), end.RootElement.GetProperty("timestamp").GetDateTimeOffset());
        StringAssert.EndsWith(PreviewEventName(cpuLines[0]), ".cpuTicks.100");
        StringAssert.EndsWith(PreviewEventName(cpuLines[1]), ".cpuTicks.107");
        Assert.IsTrue(now > origin.AddSeconds(7), "The synchronous sink must charge work after sampling.");
    }

    [TestMethod]
    public void PreviewResourceDiagnosticsRejectStaleMismatchedOrInterruptedPairsAndCaptureFailureBeforeFlush()
    {
        int captures = 0;
        int capturesAtFailurePhase = -1;
        using var listener = new ResourceCostTraceListener(() => { });
        Trace.Listeners.Add(listener);
        PreviewResourceSample Capture() { captures++; return new(captures, null); }
        try
        {
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.ComActivationStarted, Capture);
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.HandlerDoPreviewReturned, Capture);
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.ComActivationReturned, Capture);
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.HandlerStreamInitializeStarted, Capture);
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.ManagedEntry, Capture);
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.HandlerStreamInitializeReturned, Capture);
            Assert.AreEqual(2, captures, "Unpaired terminals cannot invent endpoint counters.");
            Assert.IsTrue(listener.Events.All(value => value.EndsWith(".unpaired", StringComparison.Ordinal)));
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.HandlerDoPreviewStarted, Capture);
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.PreviewSessionFailed, Capture,
                () => { capturesAtFailurePhase = captures; });
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.HandlerDoPreviewReturned, Capture);
        }
        finally { Trace.Listeners.Remove(listener); }
        Assert.AreEqual(4, captures);
        Assert.AreEqual(4, capturesAtFailurePhase, "Failure endpoint must precede its phase sink.");
        Assert.IsTrue(listener.Events.Contains("preview.host.resources.HandlerDoPreviewStarted.cpuTicks.3"));
        Assert.IsTrue(listener.Events.Contains("preview.host.resources.PreviewSessionFailed.cpuTicks.4"));
        Assert.AreEqual("preview.host.resources.HandlerDoPreviewReturned.unpaired", listener.Events[^1]);
    }

    [TestMethod]
    public void PreviewResourceDiagnosticsRepeatedStartDiscardsTheSingleOldSlot()
    {
        int captures = 0;
        using var listener = new ResourceCostTraceListener(() => { });
        Trace.Listeners.Add(listener);
        PreviewResourceSample Capture() => new(++captures, null);
        try
        {
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.ComActivationStarted, Capture);
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.ComActivationStarted, Capture);
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.ComActivationReturned, Capture);
        }
        finally { Trace.Listeners.Remove(listener); }
        Assert.AreEqual(3, captures);
        Assert.AreEqual("preview.host.resources.ComActivationStarted.unpaired", listener.Events[0]);
        Assert.IsFalse(listener.Events.Any(value => value.EndsWith(".cpuTicks.1", StringComparison.Ordinal)));
        Assert.IsTrue(listener.Events.Contains("preview.host.resources.ComActivationStarted.cpuTicks.2"));
        Assert.IsTrue(listener.Events.Contains("preview.host.resources.ComActivationReturned.cpuTicks.3"));
    }

    [TestMethod]
    public void PreviewResourceDiagnostics_InitializeEndpointsExposeCumulativeCpuWithoutContent()
    {
        using var listener = new PreviewTraceCaptureListener();
        Trace.Listeners.Add(listener);
        try
        {
            PreviewHostEntry.TraceStage(PreviewHostStage.HandlerStreamInitializeStarted);
            PreviewHostEntry.TraceStage(PreviewHostStage.HandlerStreamInitializeReturned);
        }
        finally { Trace.Listeners.Remove(listener); }
        string[] resources = listener.Lines.Where(line =>
            PreviewEventName(line)
                .StartsWith("preview.host.resources.", StringComparison.Ordinal)).ToArray();
        Assert.HasCount(2, resources, "Stage timestamps alone cannot distinguish CPU work from low-CPU waiting.");
        Assert.IsTrue(resources.All(DiagnosticLogLine.IsSafe));
        StringAssert.Contains(resources[0], "HandlerStreamInitializeStarted.cpuTicks.");
        StringAssert.Contains(resources[1], "HandlerStreamInitializeReturned.cpuTicks.");
    }

    [TestMethod]
    public void PreviewResourceDiagnosticsUseBoundedInvariantCumulativeCountersAndClosedFields()
    {
        var io = new PreviewIoCounters {
            ReadOperations = ulong.MaxValue, WriteOperations = ulong.MaxValue, OtherOperations = ulong.MaxValue,
            ReadBytes = ulong.MaxValue, WriteBytes = ulong.MaxValue, OtherBytes = ulong.MaxValue,
        };
        int captures = 0;
        using var listener = new PreviewTraceCaptureListener();
        Trace.Listeners.Add(listener);
        var previousCulture = System.Globalization.CultureInfo.CurrentCulture;
        try
        {
            System.Globalization.CultureInfo.CurrentCulture = System.Globalization.CultureInfo.GetCultureInfo("ar-SA");
            foreach (PreviewHostStage stage in Enum.GetValues<PreviewHostStage>())
                PreviewHostResourceDiagnostics.Trace(stage, () => { captures++; return new(long.MaxValue, io); });
        }
        finally { System.Globalization.CultureInfo.CurrentCulture = previousCulture; Trace.Listeners.Remove(listener); }
        Assert.AreEqual(8, captures);
        Assert.HasCount(25, listener.Lines);
        Assert.IsTrue(listener.Lines.All(DiagnosticLogLine.IsSafe));
        foreach (string line in listener.Lines)
        {
            using var document = JsonDocument.Parse(line);
            Assert.AreEqual(JsonValueKind.Null, document.RootElement.GetProperty("durationMs").ValueKind);
            Assert.IsTrue(PreviewEventName(line).Length <= 160);
        }
        StringAssert.Contains(listener.Lines[0], "cpuTicks.9223372036854775807");
        StringAssert.Contains(listener.Lines[1], "read.18446744073709551615.write.18446744073709551615.other.18446744073709551615");
    }

    [TestMethod]
    public void PreviewResourceDiagnosticsUnavailableIsNotZeroOrExceptionContent()
    {
        using var listener = new PreviewTraceCaptureListener();
        Trace.Listeners.Add(listener);
        try
        {
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.HandlerStreamInitializeStarted,
                () => throw new IOException(@"C:\private\customer report.html"));
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.HandlerStreamInitializeReturned,
                () => new(1234, null));
            PreviewHostResourceDiagnostics.Trace(PreviewHostStage.ManagedEntry,
                () => throw new AssertFailedException("unmeasured stage must not query counters"));
        }
        finally { Trace.Listeners.Remove(listener); }
        CollectionAssert.AreEqual(new[] {
            "preview.host.resources.HandlerStreamInitializeStarted.unavailable",
            "preview.host.resources.HandlerStreamInitializeReturned.cpuTicks.1234",
            "preview.host.io.HandlerStreamInitializeReturned.unavailable",
        }, listener.Lines.Select(PreviewEventName).ToArray());
        Assert.IsTrue(listener.Lines.All(DiagnosticLogLine.IsSafe));
        Assert.IsTrue(listener.Lines.All(line => !line.Contains("customer", StringComparison.Ordinal)));
    }

    [TestMethod]
    public void PreviewResourceDiagnosticsReadCurrentProcessAndRejectInvalidIoHandle()
    {
        PreviewResourceSample sample = PreviewHostResourceDiagnostics.Capture();
        Assert.IsTrue(sample.CpuTicks >= 0);
        Assert.IsNotNull(sample.Io);
        Assert.AreEqual(48, System.Runtime.InteropServices.Marshal.SizeOf<PreviewIoCounters>());
        using var invalid = new Microsoft.Win32.SafeHandles.SafeProcessHandle(IntPtr.Zero, ownsHandle: false);
        Assert.IsNull(PreviewHostResourceDiagnostics.ReadIo(invalid));
    }

    [STATestMethod]
    public void PreviewResourceDiagnosticsSinkFailureDoesNotPreventTheRealInitializerCall()
    {
        var fixture = CreatePreviewEvidenceFixture();
        using var listener = new ThrowingPreviewTraceListener();
        Trace.Listeners.Add(listener);
        var initializer = new RecordingStreamInitializer();
        try
        {
            using var session = new ShellPreviewSession(fixture.Source, PreviewClsid);
            const System.Reflection.BindingFlags flags = System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic;
            typeof(ShellPreviewSession).GetField("_handlerObject", flags)!.SetValue(session, initializer);
            typeof(ShellPreviewSession).GetMethod("InitializeHandler", flags)!.Invoke(session, null);
            Assert.AreEqual(1, initializer.Calls);
        }
        finally { Trace.Listeners.Remove(listener); }
    }

    [TestMethod]
    public void Resolve_UsesDirectExtensionRegistration()
    {
        var values = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase)
        {
            [$@".docx\shellex\{ShellPreviewHandlerResolver.PreviewHandlerAssociation}"] =
                PreviewClsid.ToString("B"),
        };
        var resolver = new ShellPreviewHandlerResolver(
            key => values.GetValueOrDefault(key));

        Assert.AreEqual(PreviewClsid, resolver.Resolve("proposal.docx"));
    }

    [TestMethod]
    public void Resolve_FallsBackToProgIdRegistration()
    {
        var values = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase)
        {
            [".xlsx"] = "Excel.Sheet.12",
            [$@"Excel.Sheet.12\shellex\{ShellPreviewHandlerResolver.PreviewHandlerAssociation}"] =
                PreviewClsid.ToString("B"),
        };
        var resolver = new ShellPreviewHandlerResolver(
            key => values.GetValueOrDefault(key));

        Assert.AreEqual(PreviewClsid, resolver.Resolve("budget.xlsx"));
    }

    [TestMethod]
    public void Resolve_UnknownExtensionReturnsNull()
    {
        var resolver = new ShellPreviewHandlerResolver(_ => null);

        Assert.IsNull(resolver.Resolve("archive.unknown"));
    }

    [TestMethod]
    public void LaunchSpec_UsesStructuredArgumentsWithoutShellOrElevation()
    {
        string appDirectory = Path.Combine("C:\\", "Program Files", "VibeTable");
        string documentPath = Path.Combine("C:\\", "Private Files", "quarterly report.docx");

        var spec = PreviewHostLaunchSpec.Create(
            appDirectory,
            documentPath,
            PreviewClsid);
        var startInfo = spec.CreateStartInfo();

        Assert.AreEqual(
            Path.Combine(
                appDirectory,
                PreviewHostLaunchSpec.ExecutableName),
            startInfo.FileName);
        Assert.IsFalse(startInfo.UseShellExecute);
        Assert.AreEqual(string.Empty, startInfo.Verb);
        CollectionAssert.AreEqual(
            new[]
            {
                "--preview-host",
                "--file",
                documentPath,
                "--handler",
                PreviewClsid.ToString("D"),
            },
            startInfo.ArgumentList.ToArray());
    }

    [TestMethod]
    public void LaunchSpec_RejectsEmptyHandlerClsid()
    {
        Assert.Throws<ArgumentException>(() => PreviewHostLaunchSpec.Create(
            "C:\\VibeTable",
            "C:\\Documents\\report.docx",
            Guid.Empty));
    }

    [TestMethod]
    public void PreviewEvidence_RequiresTheClosedTestModeArgumentPair()
    {
        string controls = @"C:\VibeTable\build\qa\controls";
        var launch = PreviewHostLaunchSpec.Create(
            @"C:\VibeTable", @"C:\VibeTable\files\native.txt", PreviewClsid, controls);
        string[] arguments = launch.CreateStartInfo().ArgumentList.Skip(1).ToArray();
        Assert.IsTrue(PreviewHostArguments.TryParse(arguments, out var parsed));
        Assert.AreEqual(controls, parsed.TestEvidenceDirectory);
        Assert.IsFalse(PreviewHostArguments.TryParse(
            arguments.Take(4).Concat(["--e2e-controls-dir", controls]).ToArray(), out _));
        Assert.IsFalse(PreviewHostArguments.TryParse(
            arguments.Take(4).Concat(["--test-mode", "--e2e-controls-dir", "relative"]).ToArray(), out _));
    }

    [TestMethod]
    public void CanPreview_RequiresExistingFileAndRegisteredHandler()
    {
        string temp = Path.Combine(
            Path.GetTempPath(), "vibetable-preview-probe-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(temp);
        try
        {
            string documentPath = Path.Combine(temp, "report.docx");
            File.WriteAllText(documentPath, "test");
            var resolver = new ShellPreviewHandlerResolver(
                key => key.EndsWith(
                    $@".docx\shellex\{ShellPreviewHandlerResolver.PreviewHandlerAssociation}",
                    StringComparison.OrdinalIgnoreCase)
                    ? PreviewClsid.ToString("B")
                    : null);
            using var preview = new ShellDocumentPreview(resolver, temp);

            Assert.IsTrue(preview.CanPreview(documentPath));
            Assert.IsFalse(preview.CanPreview(Path.Combine(temp, "missing.docx")));
        }
        finally
        {
            try { Directory.Delete(temp, recursive: true); }
            catch { }
        }
    }

    [TestMethod]
    public void Show_MissingHelperKeepsPublicCodeAndEmitsClosedFixedDiagnostic()
    {
        string root = Path.Combine(
            Path.GetTempPath(), "vibetable-preview-missing-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            string documentPath = Path.Combine(root, "report.docx");
            File.WriteAllText(documentPath, "test");
            var resolver = new ShellPreviewHandlerResolver(
                key => key.EndsWith(
                    $@".docx\shellex\{ShellPreviewHandlerResolver.PreviewHandlerAssociation}",
                    StringComparison.OrdinalIgnoreCase)
                    ? PreviewClsid.ToString("B")
                    : null);
            using var preview = new ShellDocumentPreview(resolver, root);
            using var listener = new PreviewTraceCaptureListener();
            Trace.Listeners.Add(listener);
            try
            {
                var error = Assert.Throws<DocumentPreviewException>(
                    () => preview.Show(documentPath));

                Assert.AreEqual("PREVIEW_HOST_CREATE_FAILED", error.Code);
            }
            finally
            {
                Trace.Listeners.Remove(listener);
            }

            Assert.HasCount(1, listener.Lines);
            string line = listener.Lines[0];
            Assert.IsTrue(DiagnosticLogLine.IsSafe(line), line);
            using JsonDocument document = JsonDocument.Parse(line);
            Assert.AreEqual(
                "document-preview",
                document.RootElement.GetProperty("module").GetString());
            Assert.AreEqual(
                "preview.host.spawn.failed",
                document.RootElement.GetProperty("event").GetString());
            Assert.AreEqual(
                "PREVIEW_HOST_EXECUTABLE_MISSING",
                document.RootElement.GetProperty("errorCode").GetString());
            Assert.IsFalse(line.Contains(root, StringComparison.Ordinal));
        }
        finally
        {
            try { Directory.Delete(root, recursive: true); }
            catch { }
        }
    }

    [TestMethod]
    public void Show_ResolverFailureEmitsClosedEventWithoutSensitiveContent()
    {
        const string SensitiveMessage = @"C:\Users\customer\private-report.docx";
        string root = Path.Combine(
            Path.GetTempPath(), "vibetable-preview-resolve-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            string documentPath = Path.Combine(root, "secret quarter.docx");
            File.WriteAllText(documentPath, "test");
            var resolver = new ShellPreviewHandlerResolver(
                _ => throw new InvalidOperationException(SensitiveMessage));
            using var preview = new ShellDocumentPreview(resolver, root);
            using var listener = new PreviewTraceCaptureListener();
            Trace.Listeners.Add(listener);
            try
            {
                var error = Assert.Throws<DocumentPreviewException>(
                    () => preview.Show(documentPath));

                Assert.AreEqual("PREVIEW_HANDLER_UNAVAILABLE", error.Code);
            }
            finally
            {
                Trace.Listeners.Remove(listener);
            }

            Assert.HasCount(1, listener.Lines);
            string line = listener.Lines[0];
            Assert.IsTrue(DiagnosticLogLine.IsSafe(line), line);
            using JsonDocument document = JsonDocument.Parse(line);
            Assert.AreEqual(
                "document-preview",
                document.RootElement.GetProperty("module").GetString());
            Assert.AreEqual(
                "preview.host.resolve.failed",
                document.RootElement.GetProperty("event").GetString());
            Assert.AreEqual(
                $"InvalidOperationException(0x{new InvalidOperationException().HResult:X8})",
                document.RootElement.GetProperty("errorCode").GetString());
            Assert.IsFalse(line.Contains(SensitiveMessage, StringComparison.Ordinal));
            Assert.IsFalse(line.Contains(documentPath, StringComparison.Ordinal));
            Assert.IsFalse(line.Contains("secret quarter", StringComparison.Ordinal));
        }
        finally
        {
            try { Directory.Delete(root, recursive: true); }
            catch { }
        }
    }

    [TestMethod]
    public void PreviewStartDiagnostics_LegacyPlainTextIsDroppedWhileClosedEventsPersist()
    {
        DirectoryInfo? repository = new(AppContext.BaseDirectory);
        while (repository is not null && !File.Exists(Path.Combine(repository.FullName, "qa", "next.py")))
            repository = repository.Parent;
        Assert.IsNotNull(
            repository, "Preview start diagnostics must stay inside the repository build tree.");
        string root = Path.Combine(
            repository.FullName,
            "build", "qa", "preview-start-diagnostics",
            Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        string logPath = Path.Combine(root, "desktop.log");

        using (var listener = new RotatingDiagnosticTraceListener(logPath))
        {
            listener.WriteLine(
                $"Preview host start failed (TimeoutException, 0x{new TimeoutException().HResult:X8}).");
            listener.WriteLine(DiagnosticEvent.Failure(
                "document-preview",
                "preview.host.input-idle.failed",
                $"TimeoutException(0x{new TimeoutException().HResult:X8})"));
        }

        string[] persisted = File.ReadAllLines(logPath);
        Assert.HasCount(1, persisted);
        Assert.IsTrue(DiagnosticLogLine.IsSafe(persisted[0]));
        Assert.IsFalse(persisted[0].Contains("Preview host", StringComparison.Ordinal));
    }

    [TestMethod]
    public void PreviewStageDiagnosticsPersistClosedEventsWithoutExceptionContent()
    {
        var fixture = CreatePreviewEvidenceFixture();
        string logPath = Path.Combine(fixture.Controls, "preview-1234.log");
        using (var listener = new RotatingDiagnosticTraceListener(logPath))
        {
            Trace.Listeners.Add(listener);
            try
            {
                foreach (PreviewHostStage stage in Enum.GetValues<PreviewHostStage>())
                    PreviewHostEntry.TraceStage(stage);
                PreviewHostEntry.TraceStage(PreviewHostStage.PreviewSessionFailed,
                    new IOException(fixture.Source));
            }
            finally
            {
                Trace.Listeners.Remove(listener);
            }
        }
        string[] lines = File.ReadAllLines(logPath);
        string[] phaseLines = lines.Where(line =>
            PreviewEventName(line)
                .StartsWith("preview.host.phase.", StringComparison.Ordinal)).ToArray();
        Assert.HasCount(Enum.GetValues<PreviewHostStage>().Length + 1, phaseLines);
        Assert.IsTrue(lines.All(DiagnosticLogLine.IsSafe));
        Assert.IsTrue(lines.All(line => !line.Contains(fixture.Source, StringComparison.Ordinal)));
        using var failure = JsonDocument.Parse(phaseLines[^1]);
        Assert.AreEqual("IOException(0x80131620)",
            failure.RootElement.GetProperty("errorCode").GetString());
        Assert.AreEqual("preview.host.phase.PreviewSessionFailed",
            failure.RootElement.GetProperty("event").GetString());
    }

    [TestMethod]
    public void PreviewStageDiagnosticsCannotReplaceProductFailureWhenTheSinkThrows()
    {
        using var listener = new ThrowingPreviewTraceListener();
        Trace.Listeners.Add(listener);
        try
        {
            PreviewHostEntry.TraceStage(PreviewHostStage.ManagedEntry);
            using var session = new ShellPreviewSession(
                @"C:\synthetic\report.docx",
                Guid.Parse("11111111-1111-4111-8111-111111111111"));
            Assert.Throws<PreviewHostLoadException>(() => session.Start(IntPtr.Zero, 100, 80));
        }
        finally
        {
            Trace.Listeners.Remove(listener);
        }
    }

    [TestMethod]
    public void PreviewSessionFailureReportsTheActualActivationBoundary()
    {
        using var listener = new PreviewTraceCaptureListener();
        Trace.Listeners.Add(listener);
        try
        {
            using var session = new ShellPreviewSession(
                @"C:\synthetic\report.docx",
                Guid.Parse("11111111-1111-4111-8111-111111111111"));
            Assert.Throws<PreviewHostLoadException>(() => session.Start(IntPtr.Zero, 100, 80));
        }
        finally
        {
            Trace.Listeners.Remove(listener);
        }
        string[] events = listener.Lines.Select(line =>
        {
            using var document = JsonDocument.Parse(line);
            return document.RootElement.GetProperty("event").GetString()!.Split(".handler.")[0];
        }).Where(value => value.StartsWith("preview.host.phase.", StringComparison.Ordinal)).ToArray();
        CollectionAssert.AreEqual(new[]
        {
            "preview.host.phase.ComActivationStarted",
            "preview.host.phase.PreviewSessionFailed",
        }, events);
    }

    [STATestMethod]
    public void PreviewInitializationReportsSafeClsidApartmentAndActualInnerStageOrder()
    {
        var fixture = CreatePreviewEvidenceFixture();
        using var listener = new PreviewTraceCaptureListener();
        Trace.Listeners.Add(listener);
        try
        {
            foreach (bool useStream in new[] { false, true })
            {
                int lineOffset = listener.Lines.Count;
                var file = new RecordingFileInitializer();
                var stream = new RecordingStreamInitializer();
                using var session = new ShellPreviewSession(fixture.Source, PreviewClsid);
                const System.Reflection.BindingFlags flags = System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic;
                typeof(ShellPreviewSession).GetField("_handlerObject", flags)!.SetValue(session, useStream ? stream : file);
                typeof(ShellPreviewSession).GetMethod("InitializeHandler", flags)!.Invoke(session, null);
                string[] phases = listener.Lines.Skip(lineOffset).Where(line =>
                    PreviewEventName(line)
                        .StartsWith("preview.host.phase.", StringComparison.Ordinal)).Select(line =>
                {
                    Assert.IsTrue(DiagnosticLogLine.IsSafe(line));
                    Assert.IsFalse(line.Contains(fixture.Source, StringComparison.Ordinal));
                    using var document = JsonDocument.Parse(line);
                    Assert.AreEqual(JsonValueKind.Null, document.RootElement.GetProperty("errorCode").ValueKind);
                    string value = document.RootElement.GetProperty("event").GetString()!;
                    StringAssert.Contains(value, $".handler.{PreviewClsid:N}.apartment.STA");
                    return value.Split(".handler.")[0];
                }).ToArray();
                if (useStream)
                {
                    CollectionAssert.AreEqual(new[] {
                        "preview.host.phase.HandlerStreamQueryStarted", "preview.host.phase.HandlerStreamQueryReturned",
                        "preview.host.phase.HandlerStreamCreateStarted", "preview.host.phase.HandlerStreamCreateReturned",
                        "preview.host.phase.HandlerStreamInitializeStarted", "preview.host.phase.HandlerStreamInitializeReturned",
                    }, phases);
                    Assert.AreEqual(1, stream.Calls);
                    StringAssert.Contains(listener.Lines[lineOffset + 3], ".hr.0x00000000");
                }
                else
                {
                    CollectionAssert.AreEqual(new[] {
                        "preview.host.phase.HandlerStreamQueryStarted", "preview.host.phase.HandlerStreamQueryReturned",
                        "preview.host.phase.HandlerFileQueryStarted", "preview.host.phase.HandlerFileQueryReturned",
                        "preview.host.phase.HandlerFileInitializeStarted", "preview.host.phase.HandlerFileInitializeReturned",
                    }, phases);
                    Assert.AreEqual(fixture.Source, file.Path);
                }
            }
        }
        finally { Trace.Listeners.Remove(listener); }
    }

    private sealed class RecordingFileInitializer : IInitializeWithFile
    {
        internal string? Path { get; private set; }
        public void Initialize(string filePath, uint mode) { Assert.AreEqual(0U, mode); Path = filePath; }
    }

    private sealed class RecordingStreamInitializer : IInitializeWithStream
    {
        internal int Calls { get; private set; }
        public void Initialize(System.Runtime.InteropServices.ComTypes.IStream stream, uint mode)
        { Assert.IsNotNull(stream); Assert.AreEqual(0U, mode); Calls++; }
    }

    [TestMethod]
    public void PreviewHostArguments_ParseAbsolutePathAndHandler()
    {
        string documentPath = Path.Combine("C:\\", "Private Files", "quarterly report.docx");

        bool parsed = PreviewHostArguments.TryParse(
            ["--handler", PreviewClsid.ToString("D"), "--file", documentPath],
            out var arguments);

        Assert.IsTrue(parsed);
        Assert.AreEqual(documentPath, arguments.FilePath);
        Assert.AreEqual(PreviewClsid, arguments.HandlerClsid);
    }

    [TestMethod]
    public void PreviewHostArguments_RejectRelativeOrDuplicateInput()
    {
        Assert.IsFalse(PreviewHostArguments.TryParse(
            ["--file", "relative.docx", "--handler", PreviewClsid.ToString("D")],
            out _));
        Assert.IsFalse(PreviewHostArguments.TryParse(
            ["--file", "C:\\Documents\\one.docx", "--file", "C:\\Documents\\two.docx"],
            out _));
    }

    [TestMethod]
    public void PreviewHostArguments_RejectMalformedClosedArgumentSet()
    {
        string absolute = Path.Combine("C:\\", "Documents", "report.docx");
        string handler = PreviewClsid.ToString("D");

        Assert.IsFalse(PreviewHostArguments.TryParse([], out _));
        Assert.IsFalse(PreviewHostArguments.TryParse(
            ["--file", absolute, "--unknown", handler],
            out _));
        Assert.IsFalse(PreviewHostArguments.TryParse(
            ["--handler", Guid.Empty.ToString("D"), "--file", absolute],
            out _));
        Assert.IsFalse(PreviewHostArguments.TryParse(
            ["--handler", "not-a-guid", "--file", absolute],
            out _));
        Assert.IsFalse(PreviewHostArguments.TryParse(
            ["--handler", handler, "--handler", handler],
            out _));
        Assert.IsFalse(PreviewHostArguments.TryParse(
            ["--file", " ", "--handler", handler],
            out _));
    }

    [TestMethod]
    public void ShellPreviewSession_FailsClosedForUnregisteredComHandlerAndDisposesIdempotently()
    {
        using var session = new ShellPreviewSession(
            Path.Combine("C:\\", "Documents", "report.docx"),
            Guid.Parse("11111111-1111-4111-8111-111111111111"));

        session.Resize(100, 80);
        Assert.Throws<PreviewHostLoadException>(() => session.Start(IntPtr.Zero, 100, 80));
        session.Dispose();
        session.Dispose();
    }

    [STATestMethod]
    public void ShellPreviewSession_RejectsRegisteredComClassWithoutPreviewInterface()
    {
        // FileOpenDialog is registered on supported Windows versions but is not an
        // IPreviewHandler. Constructing it does not show a dialog.
        using var session = new ShellPreviewSession(
            Path.Combine("C:\\", "Documents", "report.docx"),
            Guid.Parse("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7"));

        Assert.Throws<PreviewHostLoadException>(() => session.Start(IntPtr.Zero, 100, 80));
        session.Resize(100, 80);
        session.Dispose();
        session.Dispose();
    }

    [TestMethod]
    public void NativeRect_PreservesPixelBounds()
    {
        var rect = new NativeRect(1, 2, 300, 400);

        Assert.AreEqual(1, rect.Left);
        Assert.AreEqual(2, rect.Top);
        Assert.AreEqual(300, rect.Right);
        Assert.AreEqual(400, rect.Bottom);
    }

    [TestMethod]
    public void PreviewEvidence_NormalLaunchDoesNotWriteAControlRecord()
    {
        var fixture = CreatePreviewEvidenceFixture();
        var arguments = new PreviewHostArguments(fixture.Source, PreviewClsid);

        PreviewHostEntry.WriteEvidence(arguments, "do-preview-returned", new IntPtr(123));

        Assert.HasCount(0, Directory.GetFiles(fixture.Controls));
        Assert.AreEqual("synthetic preview evidence source", File.ReadAllText(fixture.Source));
    }

    [TestMethod]
    public void PreviewStartup_NestedFailureCannotBeReplacedByALateHandlerReturn()
    {
        var fixture = CreatePreviewEvidenceFixture();
        var startup = new PreviewStartup(new PreviewHostArguments(
            fixture.Source, PreviewClsid, fixture.Controls));

        Assert.IsTrue(startup.TryFail());
        startup.Started(new IntPtr(123));
        Assert.IsFalse(startup.TryFail(missingFile: true));

        string result = Path.Combine(fixture.Controls, "document-native-preview-result.json");
        using var record = JsonDocument.Parse(File.ReadAllText(result));
        Assert.AreEqual("failed", record.RootElement.GetProperty("outcome").GetString());
        Assert.AreEqual(0L, record.RootElement.GetProperty("hwnd").GetInt64());
    }

    [TestMethod]
    public void PreviewEvidence_ReplacesACompleteBoundRecordWithoutLeavingTemporaryFile()
    {
        var fixture = CreatePreviewEvidenceFixture();
        var arguments = new PreviewHostArguments(fixture.Source, PreviewClsid, fixture.Controls);
        string result = Path.Combine(fixture.Controls, "document-native-preview-result.json");
        PreviewHostEntry.WriteEvidence(arguments, "failed");
        using (var failure = System.Text.Json.JsonDocument.Parse(File.ReadAllText(result)))
        {
            Assert.AreEqual("failed", failure.RootElement.GetProperty("outcome").GetString());
            Assert.AreEqual(0L, failure.RootElement.GetProperty("hwnd").GetInt64());
        }

        PreviewHostEntry.WriteEvidence(arguments, "do-preview-returned", new IntPtr(123));

        using var success = System.Text.Json.JsonDocument.Parse(File.ReadAllText(result));
        var record = success.RootElement;
        CollectionAssert.AreEqual(
            new[] { "outcome", "source", "handlerClsid", "processId", "hwnd" },
            record.EnumerateObject().Select(property => property.Name).ToArray());
        Assert.AreEqual("do-preview-returned", record.GetProperty("outcome").GetString());
        Assert.AreEqual(fixture.Source, record.GetProperty("source").GetString());
        Assert.AreEqual(PreviewClsid, record.GetProperty("handlerClsid").GetGuid());
        Assert.AreEqual(Environment.ProcessId, record.GetProperty("processId").GetInt32());
        Assert.AreEqual(123L, record.GetProperty("hwnd").GetInt64());
        CollectionAssert.AreEqual(new[] { result }, Directory.GetFiles(fixture.Controls));
        Assert.AreEqual("synthetic preview evidence source", File.ReadAllText(fixture.Source));
    }

    [TestMethod]
    public void PreviewEvidence_MissingControlDirectoryCannotPublishSuccess()
    {
        var fixture = CreatePreviewEvidenceFixture();
        string missing = Path.Combine(fixture.Controls, "missing");
        var arguments = new PreviewHostArguments(fixture.Source, PreviewClsid, missing);

        Assert.Throws<DirectoryNotFoundException>(() =>
            PreviewHostEntry.WriteEvidence(arguments, "do-preview-returned", new IntPtr(123)));

        Assert.IsFalse(Directory.Exists(missing));
        Assert.HasCount(0, Directory.GetFiles(fixture.Controls));
        Assert.AreEqual("synthetic preview evidence source", File.ReadAllText(fixture.Source));
    }

    [TestMethod]
    public void PreviewEvidence_RejectsAReparseAncestorWithoutTouchingItsSyntheticTarget()
    {
        var fixture = CreatePreviewEvidenceFixture();
        string outside = Path.Combine(Path.GetDirectoryName(fixture.Controls)!, "outside");
        string actual = Path.Combine(outside, "nested");
        Directory.CreateDirectory(actual);
        string sentinel = Path.Combine(actual, "document-native-preview-result.json");
        File.WriteAllText(sentinel, "synthetic outside sentinel");
        string junction = Path.Combine(fixture.Controls, "redirected");
        CreatePreviewEvidenceJunction(junction, outside);
        try
        {
            var arguments = new PreviewHostArguments(
                fixture.Source, PreviewClsid, Path.Combine(junction, "nested"));

            Assert.Throws<IOException>(() =>
                PreviewHostEntry.WriteEvidence(arguments, "do-preview-returned", new IntPtr(123)));

            Assert.AreEqual("synthetic outside sentinel", File.ReadAllText(sentinel));
            CollectionAssert.AreEqual(new[] { sentinel }, Directory.GetFiles(actual));
        }
        finally
        {
            Directory.Delete(junction);
        }
    }

    [TestMethod]
    [DataRow("document-native-preview-result.json")]
    [DataRow("document-native-preview-result.json.tmp")]
    public void PreviewEvidence_RejectsAReparseResultOrTemporaryPath(string name)
    {
        var fixture = CreatePreviewEvidenceFixture();
        string outside = Path.Combine(Path.GetDirectoryName(fixture.Controls)!, "outside");
        Directory.CreateDirectory(outside);
        string sentinel = Path.Combine(outside, "sentinel.json");
        File.WriteAllText(sentinel, "synthetic outside sentinel");
        string link = Path.Combine(fixture.Controls, name);
        CreatePreviewEvidenceJunction(link, outside);
        try
        {
            var arguments = new PreviewHostArguments(fixture.Source, PreviewClsid, fixture.Controls);

            var error = Assert.Throws<IOException>(() =>
                PreviewHostEntry.WriteEvidence(arguments, "do-preview-returned", new IntPtr(123)));
            Assert.AreEqual(name.EndsWith(".tmp", StringComparison.Ordinal)
                ? "Preview evidence temporary file is a reparse point."
                : "Preview evidence file is a reparse point.", error.Message);

            Assert.AreEqual("synthetic outside sentinel", File.ReadAllText(sentinel));
            CollectionAssert.AreEqual(new[] { sentinel }, Directory.GetFiles(outside));
            CollectionAssert.AreEqual(new[] { link }, Directory.GetDirectories(fixture.Controls));
            Assert.HasCount(0, Directory.GetFiles(fixture.Controls));
        }
        finally
        {
            Directory.Delete(link);
        }
    }

    [TestMethod]
    public void PreviewDiagnosticsFailureNeverReplacesTheProductError()
    {
        string root = Path.Combine(
            Path.GetTempPath(), "vibetable-preview-io-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            string documentPath = Path.Combine(root, "report.docx");
            File.WriteAllText(documentPath, "test");
            var missingHelperResolver = new ShellPreviewHandlerResolver(
                key => key.EndsWith(
                    $@".docx\shellex\{ShellPreviewHandlerResolver.PreviewHandlerAssociation}",
                    StringComparison.OrdinalIgnoreCase)
                    ? PreviewClsid.ToString("B")
                    : null);
            var failingResolver = new ShellPreviewHandlerResolver(
                _ => throw new InvalidOperationException(@"C:\Users\customer\机密-report.docx"));
            using (var missingHelperPreview = new ShellDocumentPreview(missingHelperResolver, root))
            using (var resolvePreview = new ShellDocumentPreview(failingResolver, root))
            using (var listener = new ThrowingPreviewTraceListener())
            {
                Trace.Listeners.Add(listener);
                try
                {
                    var missing = Assert.Throws<DocumentPreviewException>(
                        () => missingHelperPreview.Show(documentPath));
                    Assert.AreEqual("PREVIEW_HOST_CREATE_FAILED", missing.Code);

                    var resolve = Assert.Throws<DocumentPreviewException>(
                        () => resolvePreview.Show(documentPath));
                    Assert.AreEqual("PREVIEW_HANDLER_UNAVAILABLE", resolve.Code);
                }
                finally
                {
                    Trace.Listeners.Remove(listener);
                }
            }
        }
        finally
        {
            try { Directory.Delete(root, recursive: true); }
            catch { }
        }
    }

    private sealed class ThrowingPreviewTraceListener : TraceListener
    {
        public override void Write(string? message) => ThrowForPreview(message);

        public override void WriteLine(string? message) => ThrowForPreview(message);

        // Only the document-preview diagnostics may throw; unrelated parallel
        // trace traffic from other test classes must stay untouched.
        private static void ThrowForPreview(string? message)
        {
            if (message is not null &&
                message.Contains("\"module\":\"document-preview\"", StringComparison.Ordinal))
                throw new IOException("diagnostic sink failure");
        }
    }

    private sealed class PreviewTraceCaptureListener : TraceListener
    {
        private readonly object _gate = new();
        private readonly List<string> _lines = [];

        public IReadOnlyList<string> Lines
        {
            get { lock (_gate) return [.. _lines]; }
        }

        public override void Write(string? message) => WriteLine(message);

        public override void WriteLine(string? message)
        {
            if (message is null ||
                (!message.Contains("document-preview", StringComparison.Ordinal) &&
                 !message.Contains("Preview host ", StringComparison.Ordinal)))
                return;
            lock (_gate) _lines.Add(message);
        }
    }

    private static (string Controls, string Source) CreatePreviewEvidenceFixture()
    {
        DirectoryInfo? repository = new(AppContext.BaseDirectory);
        while (repository is not null && !File.Exists(Path.Combine(repository.FullName, "qa", "next.py")))
            repository = repository.Parent;
        Assert.IsNotNull(repository, "Preview evidence tests must stay inside the repository build tree.");
        string root = Path.Combine(repository.FullName, "build", "qa", "415-preview-evidence-fix", Guid.NewGuid().ToString("N"));
        string controls = Path.Combine(root, "controls");
        Directory.CreateDirectory(controls);
        string source = Path.Combine(root, "synthetic.txt");
        File.WriteAllText(source, "synthetic preview evidence source");
        return (controls, source);
    }

    private static void CreatePreviewEvidenceJunction(string junction, string target)
    {
        // Reuse the existing Windows test junction pattern; both paths belong
        // to this test's synthetic fixture, and only the junction is unlinked.
        var start = new System.Diagnostics.ProcessStartInfo
        {
            FileName = Environment.GetEnvironmentVariable("COMSPEC") ?? "cmd.exe",
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        foreach (string argument in new[] { "/d", "/c", "mklink", "/J", junction, target })
            start.ArgumentList.Add(argument);
        using var process = System.Diagnostics.Process.Start(start);
        Assert.IsNotNull(process);
        if (!process.WaitForExit(5000))
        {
            process.Kill();
            process.WaitForExit();
            Assert.Fail("The synthetic fixture junction command did not finish.");
        }
        Assert.AreEqual(0, process.ExitCode, process.StandardError.ReadToEnd());
    }

    [STATestMethod]
    public void PreviewHostEntry_RejectsInvalidArgumentsBeforeCreatingAWindow()
    {
        var application = new Application();

        int exitCode = PreviewHostEntry.Start(application, ["--file", "relative.docx"]);

        Assert.AreEqual(2, exitCode);
        Assert.AreEqual(ShutdownMode.OnExplicitShutdown, application.ShutdownMode);
        Assert.IsNull(application.MainWindow);
        application.Shutdown();
    }

    [STATestMethod]
    [DataRow(true)]
    [DataRow(false)]
    public void ShellPreviewHost_ActivatesOnlyAfterLayoutWhileStillOpen(bool closeImmediately)
    {
        // A private, non-visible source exercises the real HwndHost layout
        // independently of other tests shutting down the process Application.
        using var trace = new PreviewTraceCaptureListener();
        using var source = new HwndSource(
            new HwndSourceParameters("Synthetic preview", 320, 200) { WindowStyle = 0 });
        // This unregistered class fails deterministically at the first COM call.
        using var host = new ShellPreviewHost(
            @"C:\synthetic\document.html", Guid.Parse("11111111-1111-4111-8111-111111111111"));
        int failures = 0;
        void Observe(object sender, DispatcherUnhandledExceptionEventArgs args)
        {
            if (args.Exception is not PreviewHostLoadException) return;
            failures++;
            args.Handled = true;
        }

        Trace.Listeners.Add(trace);
        host.Dispatcher.UnhandledException += Observe;
        try
        {
            source.RootVisual = host;
            Assert.AreNotEqual(IntPtr.Zero, host.Handle);
            Assert.IsFalse(trace.Lines.Any(line => line.Contains("ComActivationStarted", StringComparison.Ordinal)));
            if (closeImmediately) host.Dispose();
            source.Dispatcher.Invoke(DispatcherPriority.ApplicationIdle, new Action(() => { }));
            Assert.AreEqual(closeImmediately ? 0 : 1, failures);
            Assert.AreEqual(closeImmediately ? 0 : 1, trace.Lines.Count(line =>
                line.Contains("preview.host.phase.ComActivationStarted", StringComparison.Ordinal)));
        }
        finally
        {
            source.Dispatcher.UnhandledException -= Observe;
            Trace.Listeners.Remove(trace);
        }
    }

    [STATestMethod]
    public void ShellPreviewWindow_ProjectsAConstrainedHostSurface()
    {
        string path = Path.Combine("C:\\", "Documents", "quarterly report.docx");

        var window = new ShellPreviewWindow(path, PreviewClsid);

        Assert.AreEqual("预览 · quarterly report.docx", window.Title);
        Assert.AreEqual(880, window.Width);
        Assert.AreEqual(640, window.Height);
        Assert.IsInstanceOfType<ShellPreviewHost>(window.Content);
        window.Close();
    }
}
