namespace VibeTable.Workspace.Diff;

internal readonly record struct LineChange(int OldStart, int OldEnd, int NewStart, int NewEnd);

internal static class TextLineAlignment
{
    private const long MaxLcsCells = 4_000_000;
    private const int MaxEditDistance = 128;
    private const int MaxSearchComparisons = 250_000;

    public static List<LineChange>? Compare(
        List<string> before, List<string> after, bool isExtractedText, CancellationToken cancellationToken)
    {
        int start = 0, oldEnd = before.Count, newEnd = after.Count;
        if ((long)oldEnd * newEnd > MaxLcsCells)
        {
            if (isExtractedText) return null;

            // Leave small inputs untrimmed to preserve their existing LCS tie-breaking.
            while (start < oldEnd && start < newEnd && before[start] == after[start])
            {
                cancellationToken.ThrowIfCancellationRequested();
                start++;
            }
            while (oldEnd > start && newEnd > start && before[oldEnd - 1] == after[newEnd - 1])
            {
                cancellationToken.ThrowIfCancellationRequested();
                oldEnd--;
                newEnd--;
            }
        }

        if ((long)(oldEnd - start) * (newEnd - start) <= MaxLcsCells)
            return CompareMatrix(before, after, start, oldEnd, newEnd, cancellationToken);
        return CompareSparse(before, after, start, oldEnd, newEnd, cancellationToken);
    }

    private static List<LineChange> CompareMatrix(List<string> before, List<string> after,
        int start, int oldEnd, int newEnd, CancellationToken cancellationToken)
    {
        // MaxLcsCells bounds the shorter side of the matrix to at most 2,000 lines.
        int oldCount = oldEnd - start, newCount = newEnd - start;
        var lengths = new ushort[oldCount + 1, newCount + 1];
        for (int b = oldCount - 1; b >= 0; b--)
        {
            cancellationToken.ThrowIfCancellationRequested();
            for (int a = newCount - 1; a >= 0; a--)
            {
                if ((a & 255) == 0) cancellationToken.ThrowIfCancellationRequested();
                lengths[b, a] = before[start + b] == after[start + a]
                    ? checked((ushort)(lengths[b + 1, a + 1] + 1))
                    : Math.Max(lengths[b + 1, a], lengths[b, a + 1]);
            }
        }

        var changes = new List<LineChange>();
        int oldIndex = start, newIndex = start;
        while (oldIndex < oldEnd || newIndex < newEnd)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (oldIndex < oldEnd && newIndex < newEnd && before[oldIndex] == after[newIndex])
            {
                oldIndex++;
                newIndex++;
                continue;
            }
            int oldStart = oldIndex, newStart = newIndex;
            do
            {
                cancellationToken.ThrowIfCancellationRequested();
                int b = oldIndex - start, a = newIndex - start;
                if (newIndex < newEnd && (oldIndex == oldEnd || lengths[b, a + 1] > lengths[b + 1, a]))
                    newIndex++;
                else
                    oldIndex++;
            }
            while ((oldIndex < oldEnd || newIndex < newEnd)
                && !(oldIndex < oldEnd && newIndex < newEnd && before[oldIndex] == after[newIndex]));
            changes.Add(new(oldStart, oldIndex, newStart, newIndex));
        }
        return changes;
    }

    // Furthest point on a Myers diagonal after following all immediately matching lines.
    private sealed record Path(int OldEnd, int NewEnd, Path? Previous, bool Deleted);

    private static List<LineChange>? CompareSparse(List<string> before, List<string> after,
        int start, int oldEnd, int newEnd, CancellationToken cancellationToken)
    {
        if (Math.Abs(oldEnd - newEnd) > MaxEditDistance) return null;

        // At edit distance d, index i denotes i deletions and d-i insertions. Keeping
        // one predecessor per diagonal bounds the entire trace to (D+1)(D+2)/2 nodes.
        Path?[] previous = [new(start, start, null, false)];
        int comparisons = 0;
        for (int distance = 1; distance <= MaxEditDistance; distance++)
        {
            var current = new Path?[distance + 1];
            for (int i = 0; i <= distance; i++)
            {
                cancellationToken.ThrowIfCancellationRequested();
                Path? delete = i > 0 ? previous[i - 1] : null;
                Path? insert = i < previous.Length ? previous[i] : null;
                if (delete?.OldEnd == oldEnd) delete = null;
                if (insert?.NewEnd == newEnd) insert = null;
                if (delete is null && insert is null) continue;
                bool deleted = delete is not null && (insert is null || delete.OldEnd >= insert.OldEnd);
                Path parent = deleted ? delete! : insert!;
                int b = parent.OldEnd + (deleted ? 1 : 0);
                int a = parent.NewEnd + (deleted ? 0 : 1);
                while (b < oldEnd && a < newEnd)
                {
                    if (++comparisons > MaxSearchComparisons) return null;
                    if ((comparisons & 255) == 0) cancellationToken.ThrowIfCancellationRequested();
                    if (before[b] != after[a]) break;
                    b++;
                    a++;
                }
                var path = new Path(b, a, parent, deleted);
                if (b == oldEnd && a == newEnd) return TraceChanges(path);
                current[i] = path;
            }
            previous = current;
        }
        return null;
    }

    private static List<LineChange> TraceChanges(Path path)
    {
        var changes = new List<LineChange>();
        while (path.Previous is { } parent)
        {
            int b = parent.OldEnd, a = parent.NewEnd;
            var edit = new LineChange(b, b + (path.Deleted ? 1 : 0), a, a + (path.Deleted ? 0 : 1));
            if (changes.Count > 0 && edit.OldEnd == changes[^1].OldStart && edit.NewEnd == changes[^1].NewStart)
                changes[^1] = changes[^1] with { OldStart = b, NewStart = a };
            else
                changes.Add(edit);
            path = parent;
        }
        changes.Reverse();
        return changes;
    }
}
