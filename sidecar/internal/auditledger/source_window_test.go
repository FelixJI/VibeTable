package auditledger

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"
)

func sourceHistory(tb testing.TB, unrelated int) *Ledger {
	tb.Helper()
	ledger, err := Open(tb.TempDir())
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(func() { _ = ledger.Close() })
	row := func(epoch string, i int) Envelope {
		event := fmt.Sprintf("%s-%d", epoch, i)
		e, err := NewEnvelope(event, epoch, uint64(i), event, []byte(`{"type":"example","workspaceId":"sample","label":"synthetic audit payload"}`), time.Unix(int64(i), 0))
		if err != nil {
			tb.Fatal(err)
		}
		return e
	}
	rows := []Envelope{row("files", 1)}
	for n := 1; n <= unrelated; n++ {
		rows = append(rows, row("tables", n))
	}
	rows = append(rows, row("files", 2))
	if _, err := ledger.appendBatch(tb.Context(), rows); err != nil {
		tb.Fatal(err)
	}
	return ledger
}

func TestFileHistorySourceWindow(t *testing.T) {
	ctx := t.Context()
	l := sourceHistory(t, 150)
	files, err := l.VerifiedSourceWindow(ctx, "files", 2)
	if err != nil || len(files) != 2 || files[0].Envelope.SourceSequence != 2 || files[1].Envelope.SourceSequence != 1 {
		t.Fatal(len(files), err)
	}
	files[0].Envelope.Payload[0] = '!'
	if again, err := l.VerifiedSourceWindow(ctx, "files", 2); err != nil || again[0].Envelope.Payload[0] != '{' {
		t.Fatal(again, err)
	}
	part, err := l.VerifiedSourceWindow(ctx, "tables", 145)
	if err != nil || len(part) != 128 || part[0].Envelope.SourceSequence != 145 || part[127].Envelope.SourceSequence != 18 {
		t.Fatal(len(part), err)
	}
	if gap, err := l.VerifiedSourceWindow(ctx, "files", 3); err != nil || len(gap) != 0 {
		t.Fatal(gap, err)
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := l.VerifiedSourceWindow(canceled, "files", 2); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestFileHistorySourceRejectsChangedEvidence(t *testing.T) {
	for name, statement := range map[string]string{
		"missing":        "DELETE FROM audit_ledger WHERE ledger_sequence=1",
		"truncated":      "DELETE FROM audit_ledger WHERE ledger_sequence=4",
		"changed":        "UPDATE audit_ledger SET mutation_identity='later' WHERE ledger_sequence=1",
		"invalid":        "UPDATE audit_ledger SET payload='{}' WHERE ledger_sequence=1",
		"different link": "UPDATE audit_ledger SET previous_hash='unexpected' WHERE ledger_sequence=1",
	} {
		t.Run(name, func(t *testing.T) {
			l := sourceHistory(t, 2)
			if _, err := l.db.ExecContext(t.Context(), statement); err != nil {
				t.Fatal(err)
			}
			if _, err := l.VerifiedSourceWindow(t.Context(), "files", 1); !errors.Is(err, ErrChainCorrupt) {
				t.Fatal(err)
			}
			if _, err := l.VerifiedRecords(t.Context()); err == nil {
				t.Fatal("full ledger read accepted a damaged chain")
			}
		})
	}
}

func BenchmarkFileSourceWithUnrelatedRows(b *testing.B) {
	for _, count := range []int{0, 20000} {
		b.Run(fmt.Sprintf("tables_%d", count), func(b *testing.B) {
			ledger := sourceHistory(b, count)
			ctx := context.Background()
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				records, err := ledger.VerifiedSourceWindow(ctx, "files", 2)
				if err != nil || len(records) != 2 {
					b.Fatal(err, len(records))
				}
			}
		})
	}
}
