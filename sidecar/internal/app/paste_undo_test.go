package app

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	"github.com/vibetable/vibetable/sidecar/internal/productrpc"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
)

func pasteSelectionForUndo(t *testing.T, d *productrpc.Dispatcher, seed mutation.Request, first string, changes []map[string]string) pastePlan {
	t.Helper()
	keys := make([]string, len(changes))
	cells := make([][]pasteCell, len(changes))
	for i, row := range changes {
		keys[i] = *seed.Operations[i].RecordID
		for name, raw := range row {
			cells[i] = append(cells[i], pasteCell{RowIndex: i, Column: &name, RawValue: raw})
		}
	}
	response := pasteTestCall(t, d, "table.previewPaste", map[string]any{
		"collection": seed.TableID, "schemaRevision": seed.SchemaRevision,
		"selection": map[string]any{"rowKeys": keys}, "startCell": map[string]any{"rowKey": keys[0], "column": first},
		"cells": cells,
	})
	var plan pastePlan
	if response.Error != nil || json.Unmarshal(response.Result, &plan) != nil || plan.Summary["errorCount"] != 0 {
		t.Fatalf("preview: %+v %s", response.Error, response.Result)
	}
	return plan
}

func applyPasteForUndo(t *testing.T, d *productrpc.Dispatcher, table, token, key string) pasteApplyResult {
	t.Helper()
	response := pasteTestCall(t, d, "table.applyPaste", map[string]any{"collection": table, "token": token, "idempotencyKey": key})
	var applied pasteApplyResult
	if response.Error != nil || json.Unmarshal(response.Result, &applied) != nil {
		t.Fatalf("apply %s: %+v %s", key, response.Error, response.Result)
	}
	return applied
}

type pasteReadLog struct {
	pasteRowsPort
	calls int
	ids   []string
}

func (p *pasteReadLog) ReadRows(ctx context.Context, table string, ids []string) ([]map[string]any, error) {
	p.calls++
	p.ids = append(p.ids, ids...)
	return p.pasteRowsPort.ReadRows(ctx, table, ids)
}

func TestPasteUndoBatchesOnlyTheOverwrittenRowsInSelectionOrder(t *testing.T) {
	fixture, owner, dispatcher := newPasteTestRuntime(t)
	seed := fixture.request
	seed.Operations = nil
	// Cross the 200-ID query limit, starting and ending inside a reversed selection.
	const count = 201
	keys := make([]string, count+2)
	keys[0], keys[count+1] = "outside00000001", "outside00000002"
	cells := make([][]pasteCell, count)
	for i := range count {
		key := fmt.Sprintf("order%010d", i)
		seed.Operations = append(seed.Operations, mutation.Operation{
			Kind: mutation.OperationInsert, RecordID: &key, Values: map[string]any{fixture.field: "old-" + key},
		})
		keys[count-i] = key
		cells[i] = []pasteCell{{RowIndex: i, RawValue: fmt.Sprintf("new-%d", i)}}
	}
	if _, err := fixture.authority.kernel.Apply(context.Background(), seed); err != nil {
		t.Fatal(err)
	}
	reads := &pasteReadLog{pasteRowsPort: owner.rows}
	owner.rows = reads
	preview := func() productrpc.ResponseEnvelope {
		return pasteTestCall(t, dispatcher, "table.previewPaste", map[string]any{
			"collection": seed.TableID, "schemaRevision": seed.SchemaRevision,
			"selection": map[string]any{"rowKeys": keys}, "startCell": map[string]any{"rowKey": keys[1], "column": fixture.field},
			"cells": cells,
		})
	}
	response := preview()
	var plan pastePlan
	if response.Error != nil || json.Unmarshal(response.Result, &plan) != nil || len(plan.Rows) != count || !plan.CanUndo {
		t.Fatalf("unexpected preview: %+v, rows=%d, undo=%v", response.Error, len(plan.Rows), plan.CanUndo)
	}
	for i, row := range plan.Rows {
		key := keys[i+1]
		change := row.Changes[fixture.field]
		if row.TargetRowKey != key || change["before"] != "old-"+key || change["after"] != fmt.Sprintf("new-%d", i) {
			t.Fatalf("incorrect original or target at %d: %+v", i, row)
		}
	}
	if reads.calls > 2 || !reflect.DeepEqual(reads.ids, keys[1:count+1]) {
		t.Fatalf("read %d IDs in %d calls for %d targets", len(reads.ids), reads.calls, count)
	}
	keys[count] = "missing00000001"
	pasteAssertCode(t, preview(), "paste_row_not_found")
	if len(owner.plans) != 1 {
		t.Fatal("a missing row in the last batch must not create a partial plan")
	}
}

func TestPasteUndoRestoresOnlyChangedRowsInOneCommit(t *testing.T) {
	fixture, owner, dispatcher := newPasteTestRuntime(t)
	ctx := context.Background()
	seed := fixture.request
	field := fixture.field
	second, unchanged := "mutprod00000002", "mutprod00000003"
	seed.Operations[0].Values[field] = "  ht-001  "
	seed.Operations = append(seed.Operations,
		mutation.Operation{Kind: mutation.OperationInsert, RecordID: &second, Values: map[string]any{field: nil}},
		mutation.Operation{Kind: mutation.OperationInsert, RecordID: &unchanged, Values: map[string]any{field: "keep"}},
	)
	if _, err := fixture.authority.kernel.Apply(ctx, seed); err != nil {
		t.Fatal(err)
	}
	keys := []string{*seed.Operations[0].RecordID, second}
	plan := pasteSelectionForUndo(t, dispatcher, seed, field, []map[string]string{{field: "HT-001"}, {field: "HT-002"}, {field: "keep"}})
	got := applyPasteForUndo(t, dispatcher, seed.TableID, plan.Token.Token, "paste-update")
	if got.Outcome != "committed" || len(got.UpdatedRowKeys) != 2 || !reflect.DeepEqual(got.SkippedRowKeys, []any{unchanged}) ||
		got.DataRevision == nil || *got.DataRevision != 2 || got.Undo == nil || got.Undo.Token == "" || got.Undo.Token == plan.Token.Token ||
		got.Undo.SchemaRevision != seed.SchemaRevision || got.Undo.ExpiresAt <= float64(owner.now().Unix()) {
		t.Fatalf("expected a distinct guarded undo for the two changed rows, got %+v", got)
	}
	restored := applyPasteForUndo(t, dispatcher, seed.TableID, got.Undo.Token, "undo-update")
	if restored.Outcome != "committed" || restored.DataRevision == nil || *restored.DataRevision != 3 || restored.Undo != nil ||
		!reflect.DeepEqual(restored.UpdatedRowKeys, []any{keys[0], keys[1]}) {
		t.Fatalf("undo receipt = %+v", restored)
	}
	rows, err := owner.rows.ReadRows(ctx, seed.TableID, keys)
	if err != nil || len(rows) != 2 || rows[0][field] != "  ht-001  " || rows[1][field] != nil {
		t.Fatalf("restored values = %v %v", rows, err)
	}
	for _, token := range []string{plan.Token.Token, got.Undo.Token} {
		pasteAssertCode(t, pasteTestCall(t, dispatcher, "table.applyPaste", map[string]any{
			"collection": seed.TableID, "token": token, "idempotencyKey": "no-replay",
		}), "paste_token_consumed")
	}
}

func TestPasteUndoReplayedCommitNeverIssuesASecondUndo(t *testing.T) {
	fixture, _, dispatcher := newPasteTestRuntime(t)
	seed := fixture.request
	if _, err := fixture.authority.kernel.Apply(t.Context(), seed); err != nil {
		t.Fatal(err)
	}
	preview := func() pastePlan {
		return pasteSelectionForUndo(t, dispatcher, seed, fixture.field, []map[string]string{{fixture.field: "changed"}})
	}
	first, second := preview(), preview()
	applied := applyPasteForUndo(t, dispatcher, seed.TableID, first.Token.Token, "same-update")
	replayed := applyPasteForUndo(t, dispatcher, seed.TableID, second.Token.Token, "same-update")
	if applied.Undo == nil || applied.DataRevision == nil || replayed.Outcome != "committed" ||
		replayed.DataRevision == nil || *replayed.DataRevision != *applied.DataRevision || replayed.Undo != nil {
		t.Fatalf("one commit must have one undo: %+v, replay %+v", applied, replayed)
	}
	restored := applyPasteForUndo(t, dispatcher, seed.TableID, applied.Undo.Token, "undo-original")
	if restored.Outcome != "committed" || restored.Undo != nil {
		t.Fatalf("original ticket: %+v", restored)
	}
}

func TestPasteUndoOverlappingBatches(t *testing.T) {
	for _, scenario := range []string{"consecutive", "automatic update time", "external edit restored", "external edit with update time", "earlier undo already refused"} {
		t.Run(scenario, func(t *testing.T) {
			fixture, owner, dispatcher := newPasteTestRuntime(t)
			ctx, seed, field := t.Context(), fixture.request, fixture.field
			if scenario == "automatic update time" || scenario == "external edit with update time" {
				defaults, err := v2.RecommendedDefaults(v2.LogicalAutoDate)
				if err != nil {
					t.Fatal(err)
				}
				date := applySchemaProductField(t, fixture.pb, v2.FieldChangeIntent{
					Action: v2.ActionCreate, TableID: seed.TableID,
					Draft: &v2.FieldDraft{
						DisplayName: "更新时间", LogicalType: v2.LogicalAutoDate,
						Value: defaults.Value, Constraints: defaults.Constraints,
						Storage: defaults.Storage, Display: defaults.Display,
						AutoDate: &v2.AutoDateSpec{Role: "updatedAt"},
					},
				}, "paste-updated")
				seed.SchemaRevision = date.SchemaRevision
			}
			second := "mutprod00000002"
			seed.Operations[0].Values[field] = "  ht-001  "
			seed.Operations = append(seed.Operations, mutation.Operation{
				Kind: mutation.OperationInsert, RecordID: &second, Values: map[string]any{field: nil},
			})
			if _, err := fixture.authority.kernel.Apply(ctx, seed); err != nil {
				t.Fatal(err)
			}
			keys := []string{*seed.Operations[0].RecordID, second}
			check := func(one, two any) {
				t.Helper()
				rows, err := owner.rows.ReadRows(ctx, seed.TableID, keys)
				if err != nil || len(rows) != 2 || rows[0][field] != one || rows[1][field] != two {
					t.Fatalf("expected %q and %v, got %v (%v)", one, two, rows, err)
				}
			}
			paste := func(key, one, two string, count int) string {
				t.Helper()
				p := pasteSelectionForUndo(t, dispatcher, seed, field, []map[string]string{{field: one}, {field: two}})
				result := applyPasteForUndo(t, dispatcher, seed.TableID, p.Token.Token, key)
				if result.Outcome != "committed" || result.Undo == nil || len(result.UpdatedRowKeys) != count {
					t.Fatalf("paste %s: %+v", key, result)
				}
				return result.Undo.Token
			}
			undo := func(key, token string, count int) {
				t.Helper()
				result := applyPasteForUndo(t, dispatcher, seed.TableID, token, key)
				if result.Undo != nil || len(result.UpdatedRowKeys) != count ||
					(count == 0 && (result.Outcome != "conflict" || result.DataRevision != nil)) ||
					(count > 0 && (result.Outcome != "committed" || result.DataRevision == nil)) {
					t.Fatalf("undo %s: %+v", key, result)
				}
			}

			first := paste("clean", "HT-001", "HT-002", 2)
			if scenario == "external edit restored" || scenario == "external edit with update time" {
				for i, text := range []string{"outside", "HT-001"} {
					edit := seed
					edit.RequestID = fmt.Sprintf("external-%d", i)
					edit.IdempotencyKey = edit.RequestID
					edit.Operations = []mutation.Operation{{Kind: mutation.OperationUpdate, RecordID: &keys[0], Values: map[string]any{field: text}}}
					if _, err := fixture.authority.kernel.Apply(ctx, edit); err != nil {
						t.Fatal(err)
					}
				}
			}
			// Each row has a different predecessor when the third batch is undone.
			middle := paste("prefix", "archive-HT-001", "HT-002", 1)
			if scenario == "earlier undo already refused" {
				undo("undo-clean", first, 0)
				check("archive-HT-001", "HT-002")
			}
			last := paste("route", "east-001", "south-002", 2)
			undo("undo-route", last, 2)
			check("archive-HT-001", "HT-002")
			undo("undo-prefix", middle, 1)
			check("HT-001", "HT-002")
			if scenario == "consecutive" || scenario == "automatic update time" {
				undo("undo-clean", first, 2)
				check("  ht-001  ", nil)
			} else {
				undo("undo-clean", first, 0)
				check("HT-001", "HT-002")
			}
		})
	}
}

func TestPasteUndoLaterEditRollsBackEntireBatchEvenIfValueChangedBack(t *testing.T) {
	fixture, owner, dispatcher := newPasteTestRuntime(t)
	ctx := context.Background()
	seed := fixture.request
	field := fixture.field
	second := "mutprod00000002"
	seed.Operations = append(seed.Operations, mutation.Operation{Kind: mutation.OperationInsert, RecordID: &second, Values: map[string]any{field: "original"}})
	if _, err := fixture.authority.kernel.Apply(ctx, seed); err != nil {
		t.Fatal(err)
	}
	plan := pasteSelectionForUndo(t, dispatcher, seed, field, []map[string]string{{field: "A"}, {field: "B"}})
	got := applyPasteForUndo(t, dispatcher, seed.TableID, plan.Token.Token, "paste-update")
	if got.Undo == nil {
		t.Fatal("committed paste missing undo")
	}
	for _, value := range []string{"other", "B"} {
		update := seed
		update.RequestID, update.IdempotencyKey = "later-"+value, "later-"+value
		update.Operations = []mutation.Operation{{Kind: mutation.OperationUpdate, RecordID: &second, Values: map[string]any{field: value}}}
		if _, err := fixture.authority.kernel.Apply(ctx, update); err != nil {
			t.Fatal(err)
		}
	}
	undo := applyPasteForUndo(t, dispatcher, seed.TableID, got.Undo.Token, "undo-stale")
	if undo.Outcome != "conflict" || undo.Undo != nil || len(undo.UpdatedRowKeys) != 0 {
		t.Fatalf("stale undo = %+v", undo)
	}
	rows, err := owner.rows.ReadRows(ctx, seed.TableID, []string{*seed.Operations[0].RecordID, second})
	if err != nil || len(rows) != 2 || rows[0][field] != "A" || rows[1][field] != "B" {
		t.Fatalf("partial rollback: %v %v", rows, err)
	}
}

func TestPasteUndoRetainsJSONIntegerBeyondDisplayPrecision(t *testing.T) {
	fixture, _, dispatcher := newPasteTestRuntime(t)
	seed := fixture.request
	field := createSchemaProductField(t, fixture.pb, seed.TableID, v2.LogicalJSON, "Document", "undo-large-json")
	name := field.Definition.Identity.PhysicalName
	seed.SchemaRevision = field.SchemaRevision
	seed.Operations[0].Values[name] = map[string]any{"item": json.Number("9007199254740993")}
	if _, err := fixture.authority.kernel.Apply(context.Background(), seed); err != nil {
		t.Fatal(err)
	}
	read := func() string {
		row, err := fixture.pb.FindRecordById(fixture.definition.PhysicalName, *seed.Operations[0].RecordID)
		if err != nil {
			t.Fatal(err)
		}
		value, err := json.Marshal(row.GetRaw(name))
		if err != nil {
			t.Fatal(err)
		}
		return string(value)
	}
	before := read()
	if before != `{"item":9007199254740993}` {
		t.Fatalf("seed precision = %s", before)
	}
	plan := pasteSelectionForUndo(t, dispatcher, seed, name, []map[string]string{{name: `{"item":9007199254740995}`}})
	got := applyPasteForUndo(t, dispatcher, seed.TableID, plan.Token.Token, "change-json")
	if got.Undo == nil {
		t.Fatal("committed paste missing undo")
	}
	if written := read(); written != `{"item":9007199254740995}` {
		t.Errorf("incoming JSON precision changed: %s", written)
	}
	cell := plan.Rows[0].Changes[name]
	if cell["beforeText"] != before || cell["afterText"] != `{"item":9007199254740995}` {
		t.Errorf("preview must show exact numbers: %v", cell)
	}
	undo := applyPasteForUndo(t, dispatcher, seed.TableID, got.Undo.Token, "undo-json")
	if after := read(); undo.Outcome != "committed" || before != after {
		t.Fatalf("JSON precision changed: %s -> %s", before, after)
	}
}

func TestPasteUndoExpiryDropsOldValuesWithoutAffectingNewerPreview(t *testing.T) {
	fixture, owner, dispatcher := newPasteTestRuntime(t)
	ctx := context.Background()
	seed := fixture.request
	if _, err := fixture.authority.kernel.Apply(ctx, seed); err != nil {
		t.Fatal(err)
	}
	plan := pasteSelectionForUndo(t, dispatcher, seed, fixture.field, []map[string]string{{fixture.field: "current"}})
	receipt := applyPasteForUndo(t, dispatcher, seed.TableID, plan.Token.Token, "updated")
	if !plan.CanUndo || receipt.Undo == nil {
		t.Fatal("expected a reversible change")
	}
	expired := receipt.Undo.Token
	owner.now = func() time.Time { return time.Unix(int64(receipt.Undo.ExpiresAt)+1, 0) }
	pasteAssertCode(t, pasteTestCall(t, dispatcher, "table.applyPaste", map[string]any{
		"collection": seed.TableID, "token": expired, "idempotencyKey": "expired-undo",
	}), "paste_token_expired")
	next := pasteSelectionForUndo(t, dispatcher, seed, fixture.field, []map[string]string{{fixture.field: "current"}})
	if next.Summary["skipRows"] != 1 || next.CanUndo || owner.plans[expired] != nil {
		t.Fatal("expired plan retained data or changed the row")
	}
	skipped := applyPasteForUndo(t, dispatcher, seed.TableID, next.Token.Token, "unchanged")
	if skipped.DataRevision != nil || skipped.Undo != nil || len(skipped.UpdatedRowKeys) != 0 {
		t.Fatalf("no-op issued a new undo: %+v", skipped)
	}
}

func TestPasteUndoDateTimePrecision(t *testing.T) {
	fixture, owner, dispatcher := newPasteTestRuntime(t)
	seed := fixture.request
	ctx := t.Context()
	field := createSchemaProductField(t, fixture.pb, seed.TableID, v2.LogicalDateTime, "Time", "undo-datetime")
	name := field.Definition.Identity.PhysicalName
	seed.SchemaRevision = field.SchemaRevision
	seed.Operations[0].Values[name] = "2026-07-23T07:08:09.123Z"
	if _, err := fixture.authority.kernel.Apply(ctx, seed); err != nil {
		t.Fatal(err)
	}
	selected := []string{*seed.Operations[0].RecordID}
	before, err := owner.rows.ReadRows(ctx, seed.TableID, selected)
	if err != nil || len(before) != 1 || before[0][name] == nil {
		t.Fatalf("seed value = %v %v", before, err)
	}
	plan := pasteSelectionForUndo(t, dispatcher, seed, name, []map[string]string{{name: "2026-07-24T07:08:09.123456789Z"}})
	got := applyPasteForUndo(t, dispatcher, seed.TableID, plan.Token.Token, "change-datetime")
	if got.Undo == nil {
		t.Fatal("committed paste missing undo")
	}
	updated, err := owner.rows.ReadRows(ctx, seed.TableID, selected)
	if err != nil || len(updated) != 1 {
		t.Fatalf("updated value = %v %v", updated, err)
	}
	const expected = "2026-07-24T07:08:09.123Z"
	saved, err := pasteOriginal(ctx, *field.Definition, updated[0][name])
	if err != nil || plan.Rows[0].Changes[name]["after"] != expected || saved != expected {
		t.Fatalf("preview = %v, saved = %v (%v)", plan.Rows[0].Changes[name], saved, err)
	}
	repeated := pasteSelectionForUndo(t, dispatcher, seed, name, []map[string]string{{name: "2026-07-24T07:08:09.123999Z"}})
	if repeated.CanUndo || len(repeated.Rows[0].Changes) != 0 {
		t.Fatal("a sub-millisecond difference cannot change the stored value")
	}
	undo := applyPasteForUndo(t, dispatcher, seed.TableID, got.Undo.Token, "undo-datetime")
	after, err := owner.rows.ReadRows(ctx, seed.TableID, selected)
	if err != nil || undo.Outcome != "committed" || len(after) != 1 || after[0][name] != before[0][name] {
		t.Fatalf("dateTime changed during restore: %v %v %v", after, err, undo)
	}
}

func TestPasteUndoUsesTypedValuesForDateAndJSON(t *testing.T) {
	fixture, owner, dispatcher := newPasteTestRuntime(t)
	seed := fixture.request
	ctx := context.Background()
	date := createSchemaProductField(t, fixture.pb, seed.TableID, v2.LogicalDate, "Date", "undo-date")
	nested := createSchemaProductField(t, fixture.pb, seed.TableID, v2.LogicalJSON, "Payload", "undo-json")
	day, payload := date.Definition.Identity.PhysicalName, nested.Definition.Identity.PhysicalName
	seed.SchemaRevision = nested.SchemaRevision
	seed.Operations[0].Values[day] = "2026-07-24"
	seed.Operations[0].Values[payload] = "false"
	if _, err := fixture.authority.kernel.Apply(ctx, seed); err != nil {
		t.Fatal(err)
	}
	selected := []string{*seed.Operations[0].RecordID}
	before, err := owner.rows.ReadRows(ctx, seed.TableID, selected)
	if err != nil || len(before) != 1 || before[0][payload] != "false" {
		t.Fatalf("seed values = %v %v", before, err)
	}
	plan := pasteSelectionForUndo(t, dispatcher, seed, day, []map[string]string{{day: "2026-08-07", payload: "false"}})
	got := applyPasteForUndo(t, dispatcher, seed.TableID, plan.Token.Token, "change-types")
	if got.Undo == nil {
		t.Fatal("committed paste missing undo")
	}
	updated, err := owner.rows.ReadRows(ctx, seed.TableID, selected)
	if err != nil || len(updated) != 1 || updated[0][payload] != false {
		t.Fatalf("the JSON string and boolean false must remain distinct: %v %v", updated, err)
	}
	undo := applyPasteForUndo(t, dispatcher, seed.TableID, got.Undo.Token, "undo-types")
	after, err := owner.rows.ReadRows(ctx, seed.TableID, selected)
	if err != nil || undo.Outcome != "committed" || len(after) != 1 || after[0][day] != before[0][day] || after[0][payload] != "false" {
		t.Fatalf("typed values changed during restore: %v %v %v", after, err, undo)
	}
}
