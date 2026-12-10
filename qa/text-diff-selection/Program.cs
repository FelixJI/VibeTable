using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using DiffPlex;
using DiffPlex.Model;
using VibeTable.Workspace.Diff;

if (args is ["matrix", string label, string engine] && engine is "workspace" or "diffplex")
{
    foreach (int count in new[] { 3_000, 10_000 })
    {
        foreach (string scenario in new[] { "insert", "delete", "edit", "mixed", "rewrite", "repeated", "dense-repeated" })
        {
            for (int run = 1; run <= 3; run++)
            {
                await RunChildAsync(label, engine, scenario, count, run);
            }
        }
    }

    return 0;
}

if (args is ["sample", string sampleLabel, string sampleEngine, string sampleScenario, string size, string attempt])
{
    await MeasureAsync(sampleLabel, sampleEngine, sampleScenario, int.Parse(size), int.Parse(attempt));
    return 0;
}

Console.Error.WriteLine("Usage: dotnet TextDiffSelection.dll matrix <label> <workspace|diffplex>");
return 2;

static async Task RunChildAsync(string label, string engine, string scenario, int count, int run)
{
    var start = new ProcessStartInfo(Environment.ProcessPath!)
    {
        UseShellExecute = false,
        RedirectStandardOutput = true,
        RedirectStandardError = true,
    };
    foreach (string argument in new[] { typeof(Hunk).Assembly.Location, "sample", label, engine, scenario, $"{count}", $"{run}" })
    {
        start.ArgumentList.Add(argument);
    }

    using var child = Process.Start(start)!;
    Task<string> output = child.StandardOutput.ReadToEndAsync();
    Task<string> error = child.StandardError.ReadToEndAsync();
    using var watchdog = new CancellationTokenSource(TimeSpan.FromSeconds(15));
    try
    {
        await child.WaitForExitAsync(watchdog.Token);
        if (child.ExitCode == 0)
        {
            Console.Write(await output);
            return;
        }

        Console.WriteLine(JsonSerializer.Serialize(new { label, scenario, count, run, child.ExitCode, error = await error }));
    }
    catch (OperationCanceledException)
    {
        if (!child.HasExited)
        {
            child.Kill(entireProcessTree: true);
        }

        await child.WaitForExitAsync();
        Console.WriteLine(JsonSerializer.Serialize(new { label, scenario, count, run, timeoutSeconds = 15 }));
    }
}

static async Task MeasureAsync(string label, string engine, string scenario, int count, int run)
{
    var (warmBefore, warmAfter, warmExpected) = Fixture("mixed", 60);
    var (before, after, expected) = Fixture(scenario, count);
    string beforeText = string.Join('\n', before);
    string afterText = string.Join('\n', after);
    DocumentDiffRequest request = MakeRequest(beforeText, afterText);
    string warmBeforeText = string.Join('\n', warmBefore);
    string warmAfterText = string.Join('\n', warmAfter);
    DocumentDiffRequest warmup = MakeRequest(warmBeforeText, warmAfterText);
    bool library = engine == "diffplex";

    object result;
    var workspace = new DocumentDiffEngine();
    var differ = new Differ();
    for (int i = 0; i < 16; i++)
    {
        result = library
            ? differ.CreateLineDiffs(warmBeforeText, warmAfterText, ignoreWhitespace: false, ignoreCase: false)
            : await workspace.CompareAsync(warmup, CancellationToken.None);
        Hunk[]? warmActual = Groups(result);
        if (warmActual is null || !warmActual.SequenceEqual(warmExpected))
        {
            throw new InvalidDataException("Warmup result differs from the known edits.");
        }
    }

    using var process = Process.GetCurrentProcess();
    long started = Stopwatch.GetTimestamp();
    result = library
        ? differ.CreateLineDiffs(beforeText, afterText, ignoreWhitespace: false, ignoreCase: false)
        : await workspace.CompareAsync(request, CancellationToken.None);
    double elapsedMs = Stopwatch.GetElapsedTime(started).TotalMilliseconds;
    process.Refresh();
    double peakMiB = process.PeakWorkingSet64 / 1048576d;

    Hunk[]? actual = Groups(result);
    var outcome = result as DocumentDiffOutcome;
    var expectedAt = expected.ToDictionary(hunk => (hunk.Position, hunk.Kind));
    Hunk[]? located = actual?.Where(hunk => expectedAt.ContainsKey((hunk.Position, hunk.Kind))).ToArray();
    bool? replay = null;
    if (actual is not null && !actual.Any(hunk => hunk.Before.EndsWith('…') || hunk.After.EndsWith('…')))
    {
        replay = Replay(before, after, actual);
    }

    Console.WriteLine(JsonSerializer.Serialize(new
    {
        label, scenario, count, run,
        runtime = RuntimeInformation.FrameworkDescription,
        elapsedMs = Math.Round(elapsedMs, 3),
        peakMiB = Math.Round(peakMiB, 3),
        outcome = outcome?.Kind.ToString() ?? "DiffBlocks",
        failure = outcome?.Failure?.ToString(),
        visibleText = outcome?.Details?.Coverage.Areas
            .FirstOrDefault(area => area.Area == DocumentDiffCoverageArea.VisibleText)?.Status.ToString(),
        truncated = outcome?.Details?.Coverage.Truncated,
        warnings = outcome?.Details?.Warnings.Select(warning => warning.ToString()),
        expectedAdded = expected.Sum(hunk => Lines(hunk.After)),
        expectedRemoved = expected.Sum(hunk => Lines(hunk.Before)),
        added = library ? actual!.Sum(hunk => Lines(hunk.After)) : outcome?.AddedLines,
        removed = library ? actual!.Sum(hunk => Lines(hunk.Before)) : outcome?.RemovedLines,
        expectedGroups = expected.Length,
        groups = actual?.Length,
        locationsCorrect = located?.Length,
        snippetsCorrect = located?.Count(hunk => hunk == expectedAt[(hunk.Position, hunk.Kind)]),
        previewsCorrect = located?.Count(hunk =>
        {
            Hunk expectedHunk = expectedAt[(hunk.Position, hunk.Kind)];
            return PreviewMatches(hunk.Before, expectedHunk.Before) && PreviewMatches(hunk.After, expectedHunk.After);
        }),
        replay,
        expectedSample = expected.Take(6).Select(HunkSample),
        actualSample = actual?.Take(6).Select(HunkSample),
    }));
}

static (string[] Before, string[] After, Hunk[] Expected) Fixture(string scenario, int count)
{
    bool repeated = scenario is "repeated" or "dense-repeated";
    string[] before = Enumerable.Range(0, count)
        .Select(index => $"原始行 {((repeated ? index % 17 : index)):D5}  文件比较 🧪 data")
        .ToArray();
    int[] locations = [1, count / 2, count - 3];
    var edits = scenario switch
    {
        "insert" => locations.Select(position => (position, 0, 2)),
        "delete" => locations.Select(position => (position, 2, 0)),
        "edit" => locations.Select(position => (position, 2, 2)),
        "mixed" or "repeated" => Enumerable.Range(1, 15)
            .Select(index => (index * count / 16, index % 3 == 1 ? 0 : 1, index % 3 == 2 ? 0 : 1)),
        "rewrite" => new[] { (0, count, count) },
        "dense-repeated" => Enumerable.Range(0, count / 4).Select(index => (index * 4 + 1, 3, 3)),
        _ => throw new ArgumentException("Unknown scenario.", nameof(scenario)),
    };
    var after = new List<string>();
    var expected = new List<Hunk>();
    int consumed = 0;
    foreach (var (position, removed, added) in edits)
    {
        after.AddRange(before[consumed..position]);
        string[] newLines = Enumerable.Range(0, added)
            .Select(index => $"新内容 {position:D5}-{index:D5}  edited 🧩")
            .ToArray();
        expected.Add(new Hunk(position, string.Join('\n', before[position..(position + removed)]), string.Join('\n', newLines)));
        after.AddRange(newLines);
        consumed = position + removed;
    }

    after.AddRange(before[consumed..]);
    if (!Replay(before, after, expected))
    {
        throw new InvalidDataException("The generated edits fail to reconstruct the fixture.");
    }

    return (before, after.ToArray(), expected.ToArray());
}

static DocumentDiffRequest MakeRequest(string before, string after) => new(Source(before), Source(after));

static DocumentContentSource Source(string contents)
{
    byte[] bytes = Encoding.UTF8.GetBytes(contents);
    return new("fixture.txt", "text/plain", bytes.Length,
        _ => ValueTask.FromResult<Stream>(new MemoryStream(bytes, writable: false)));
}

static Hunk[]? Groups(object result) => result switch
{
    DocumentDiffOutcome outcome => outcome.Details?.Changes.Select(change =>
        new Hunk(change.Location.ParagraphIndex ?? -1, GetText(change.Before), GetText(change.After), change.Kind.ToString())).ToArray(),
    DiffResult diff => diff.DiffBlocks.Select(block => new Hunk(
        block.DeleteStartA,
        string.Join('\n', diff.PiecesOld.Skip(block.DeleteStartA).Take(block.DeleteCountA)),
        string.Join('\n', diff.PiecesNew.Skip(block.InsertStartB).Take(block.InsertCountB)))).ToArray(),
    _ => throw new ArgumentException("Unknown engine result.", nameof(result)),
};

static string GetText(DocumentDiffRichSnippet? snippet) => snippet is null ? "" : string.Concat(
    snippet.Runs.Where(run => run.Role != DocumentDiffRichRunRole.Context).Select(run => run.Text)).TrimEnd('\n');

static bool PreviewMatches(string actual, string expected) =>
    actual == expected || (actual.EndsWith('…') && expected.StartsWith(actual[..^1], StringComparison.Ordinal));

static int Lines(string text) => text.Length == 0 ? 0 : text.Count(ch => ch == '\n') + 1;

static object HunkSample(Hunk hunk) => new
{
    hunk.Position,
    hunk.Kind,
    beforeChars = hunk.Before.Length,
    afterChars = hunk.After.Length,
    before = hunk.Before.Split('\n', 2)[0],
    after = hunk.After.Split('\n', 2)[0],
};

static bool Replay(string[] before, IReadOnlyList<string> after, IReadOnlyList<Hunk> hunks)
{
    var rebuilt = new List<string>();
    int consumed = 0;
    foreach (var hunk in hunks)
    {
        string[] removed = hunk.Before.Length == 0 ? [] : hunk.Before.Split('\n');
        if (hunk.Position < consumed || hunk.Position > before.Length - removed.Length
            || !before.AsSpan(hunk.Position, removed.Length).SequenceEqual(removed))
        {
            return false;
        }

        rebuilt.AddRange(before[consumed..hunk.Position]);
        if (hunk.After.Length > 0)
        {
            rebuilt.AddRange(hunk.After.Split('\n'));
        }

        consumed = hunk.Position + removed.Length;
    }

    rebuilt.AddRange(before[consumed..]);
    return rebuilt.SequenceEqual(after);
}

sealed record Hunk(int Position, string Before, string After, string Kind)
{
    public Hunk(int position, string before, string after)
        : this(position, before, after, before.Length == 0 ? "Insert" : after.Length == 0 ? "Delete" : "Replace")
    {
    }
}
