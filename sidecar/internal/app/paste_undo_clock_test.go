package app

import (
	"fmt"
	"testing"
	"time"

	"github.com/vibetable/vibetable/sidecar/internal/computed"
	"github.com/vibetable/vibetable/sidecar/internal/formula"
	"github.com/vibetable/vibetable/sidecar/internal/lookup"
	"github.com/vibetable/vibetable/sidecar/internal/mutation"
)

func TestPasteUndoAcrossFormulaClock(t *testing.T) {
	for _, refresh := range []string{"on undo", "before undo", "between batches", "independent write"} {
		t.Run(refresh, func(t *testing.T) {
			fixture, owner, dispatcher := newPasteTestRuntime(t)
			seed, ctx := fixture.request, t.Context()
			now := time.Date(2026, time.July, 24, 7, 8, 0, 0, time.UTC)
			clock := createVersionsFormula(t, fixture.pb, seed.TableID, "paste-clock", "Minute", "NOW()")
			table, err := owner.describe(ctx, seed.TableID)
			if err != nil {
				t.Fatal(err)
			}
			seed.SchemaRevision = table.Snapshot.SchemaRevision
			calc := computed.New(lookup.NewCalculator(), formula.NewCalculator(formula.NewAppCompiler(fixture.pb)))
			kernel := mutation.New(fixture.pb, mutation.MetadataSchemaSource{}, mutation.WithFormulaCalculator(calc),
				mutation.WithClock(func() time.Time { return now }))
			fixture.authority.kernel = kernel
			title := fixture.field
			seed.Operations[0].Values[title] = "A"
			if _, err := kernel.Apply(ctx, seed); err != nil {
				t.Fatal(err)
			}
			id := *seed.Operations[0].RecordID
			paste := func(text string) string {
				t.Helper()
				p := pasteSelectionForUndo(t, dispatcher, seed, title, []map[string]string{{title: text}})
				out := applyPasteForUndo(t, dispatcher, seed.TableID, p.Token.Token, "paste-"+text)
				if out.Undo == nil {
					t.Fatalf("missing undo for %s: %+v", text, out)
				}
				return out.Undo.Token
			}
			advance := func() {
				t.Helper()
				now = now.Add(time.Minute)
				if refresh == "on undo" {
					return
				}
				req := seed
				req.Actor = mutation.Actor{Type: "system", ID: "formula-backfill"}
				req.RequestID, req.IdempotencyKey = "clock-refresh", "clock-refresh"
				req.Operations = []mutation.Operation{{Kind: mutation.OperationUpdate, RecordID: &id, Values: map[string]any{}}}
				jobCtx := formula.WithEvaluationFields(formula.WithEvaluationTime(ctx, now), map[string]bool{})
				receipt, err := kernel.RecalculateClock(jobCtx, req)
				if err != nil || receipt.ComputedFields[id][clock.Identity.PhysicalName] == nil || receipt.ChangeSetID != nil {
					t.Fatalf("clock refresh: %+v, %v", receipt, err)
				}
			}
			first := paste("B")
			if refresh == "between batches" {
				advance()
			}
			second := paste("C")
			if refresh != "between batches" {
				advance()
			}
			read := func() map[string]any {
				t.Helper()
				record, err := fixture.pb.FindRecordById(table.PhysicalName, id)
				if err != nil {
					t.Fatal(err)
				}
				return mutation.ProductRow(fixture.pb, table, record)
			}
			if refresh == "independent write" {
				// A provider edit outside the business log leaves the row version
				// unchanged. The original digest must still protect its inputs.
				record, err := fixture.pb.FindRecordById(table.PhysicalName, id)
				if err != nil {
					t.Fatal(err)
				}
				record.Set(title, "independent")
				if err := fixture.pb.Save(record); err != nil {
					t.Fatal(err)
				}
				out := applyPasteForUndo(t, dispatcher, seed.TableID, second, "restore-conflict")
				if out.Outcome != "conflict" || read()[title] != "independent" {
					t.Fatalf("provider edit not protected: %+v", out)
				}
				return
			}
			for i, token := range []string{second, first} {
				out := applyPasteForUndo(t, dispatcher, seed.TableID, token, fmt.Sprintf("restore-%d", i))
				if out.Outcome != "committed" {
					t.Fatalf("undo #%d: %+v", i+1, out)
				}
				row := read()
				if row[title] != []string{"B", "A"}[i] || row[clock.Identity.PhysicalName] != now.Format(time.RFC3339) {
					t.Fatalf("undo #%d: business value %v, clock %v", i+1, row[title], row[clock.Identity.PhysicalName])
				}
			}
		})
	}
}
