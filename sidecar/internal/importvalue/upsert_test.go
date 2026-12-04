package importvalue

import (
	"context"
	"reflect"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/fieldvalue"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
)

// recordingMatcher stubs the batch key lookup: it records every call and
// answers from fixed counts so tests can see exactly which keys reached it.
type recordingMatcher struct {
	calls  [][]any
	fields []string
	counts map[string]int
}

func (recorder *recordingMatcher) match(_ context.Context, _, field string, values []any) ([]int, error) {
	recorder.calls = append(recorder.calls, values)
	recorder.fields = append(recorder.fields, field)
	counts := make([]int, len(values))
	for index, value := range values {
		if text, ok := value.(string); ok {
			counts[index] = recorder.counts[text]
		}
	}
	return counts, nil
}

func (recorder *recordingMatcher) lookedUp() []any {
	var all []any
	for _, call := range recorder.calls {
		all = append(all, call...)
	}
	return all
}

func diagnosticCode(diagnostic *Diagnostic) string {
	if diagnostic == nil {
		return ""
	}
	return diagnostic.Code
}

func TestUpsertPreviewMatchesRowsByNormalizedKey(t *testing.T) {
	ctx := context.Background()
	recorder := &recordingMatcher{counts: map[string]int{"known": 1, "dup": 2}}
	service := &Service{kernel: fieldvalue.New(), matcher: recorder.match}
	text := importDefinition(t, v2.LogicalText)
	key := text.Identity.PhysicalName
	for _, test := range []struct {
		name       string
		values     map[string]any
		mode       fieldvalue.WriteMode
		diagnostic string
	}{
		{name: "matched", values: map[string]any{key: "known"}, mode: fieldvalue.Update},
		{name: "new", values: map[string]any{key: "new"}, mode: fieldvalue.Insert},
		{name: "absent", values: map[string]any{"other": 1}, mode: fieldvalue.Insert, diagnostic: "import_upsert_key_missing"},
		{name: "null", values: map[string]any{key: nil}, mode: fieldvalue.Insert, diagnostic: "import_upsert_key_missing"},
		{name: "ambiguous", values: map[string]any{key: "dup"}, mode: fieldvalue.Update, diagnostic: "import_upsert_key_not_unique"},
	} {
		lookup, err := service.matchUpsertRows(ctx, "tbl", text, key, []Row{{Values: test.values}})
		if err != nil {
			t.Fatal(err)
		}
		mode, diagnostic := lookup.mode(0, key)
		if diagnostic != nil && diagnostic.Field != key {
			t.Fatalf("%s: diagnostic field = %q", test.name, diagnostic.Field)
		}
		if mode != test.mode || diagnosticCode(diagnostic) != test.diagnostic {
			t.Fatalf("%s: mode=%s diagnostic=%q", test.name, mode, diagnosticCode(diagnostic))
		}
	}
	// Only rows with a usable key reach the lookup, one call per row set.
	if lookups := recorder.lookedUp(); !reflect.DeepEqual(lookups, []any{"known", "new", "dup"}) {
		t.Fatalf("lookups = %v", lookups)
	}
	for _, field := range recorder.fields {
		if field != key {
			t.Fatalf("lookup field = %q, want %q", field, key)
		}
	}

	// The lookup uses the normalized value, so CSV-shaped keys match like apply.
	number := importDefinition(t, v2.LogicalNumber)
	recorder = &recordingMatcher{}
	service.matcher = recorder.match
	lookup, err := service.matchUpsertRows(ctx, "tbl", number, key, []Row{
		{Values: map[string]any{key: "1,001"}},
		{Values: map[string]any{key: "not a number"}},
		{Values: map[string]any{key: ""}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if lookups := recorder.lookedUp(); !reflect.DeepEqual(lookups, []any{float64(1001)}) {
		t.Fatalf("number lookups = %v", lookups)
	}
	for index, want := range []string{"", "", "import_upsert_key_missing"} {
		if code := diagnosticCode(lookup.diagnostics[index]); code != want {
			t.Fatalf("row %d: diagnostic = %q, want %q", index, code, want)
		}
	}
	if mode, diagnostic := lookup.mode(0, key); mode != fieldvalue.Insert || diagnostic != nil {
		t.Fatalf("row 0: mode=%s diagnostic=%v", mode, diagnostic)
	}
	// An empty text key is a literal value, exactly like apply treats it.
	recorder = &recordingMatcher{}
	service.matcher = recorder.match
	lookup, err = service.matchUpsertRows(
		ctx, "tbl", text, key, []Row{{Values: map[string]any{key: ""}}},
	)
	if err != nil || lookup.diagnostics[0] != nil {
		t.Fatalf("empty text key: diagnostics=%v err=%v", lookup.diagnostics, err)
	}
	if mode, diagnostic := lookup.mode(0, key); mode != fieldvalue.Insert || diagnostic != nil {
		t.Fatalf("empty text key: mode=%s diagnostic=%v", mode, diagnostic)
	}
	if lookups := recorder.lookedUp(); !reflect.DeepEqual(lookups, []any{""}) {
		t.Fatalf("empty text key lookups = %v", lookups)
	}
}

func TestUpsertPreviewBatchesKeysAndKeepsRowOrder(t *testing.T) {
	ctx := context.Background()
	recorder := &recordingMatcher{counts: map[string]int{"a": 1, "b": 2}}
	service := &Service{kernel: fieldvalue.New(), matcher: recorder.match}
	text := importDefinition(t, v2.LogicalText)
	key := text.Identity.PhysicalName
	rows := []Row{
		{Values: map[string]any{key: "b"}},
		{Values: map[string]any{key: "a"}},
		{Values: map[string]any{key: "a"}},
		{Values: map[string]any{key: "new"}},
		{Values: map[string]any{}},
		{Values: map[string]any{key: "b"}},
	}
	lookup, err := service.matchUpsertRows(ctx, "tbl", text, key, rows)
	if err != nil {
		t.Fatal(err)
	}
	// Every usable key reaches one lookup in row order and each row gets the
	// result of its own key; an unusable key is reported instead of looked up.
	if want := []int{2, 1, 1, 0, 0, 2}; !reflect.DeepEqual(lookup.counts, want) {
		t.Fatalf("counts = %v, want %v", lookup.counts, want)
	}
	for index := range rows {
		if want := index == 4; (lookup.diagnostics[index] != nil) != want {
			t.Fatalf("row %d diagnostics = %v", index, lookup.diagnostics[index])
		}
	}
	if len(recorder.calls) != 1 || !reflect.DeepEqual(recorder.calls[0], []any{"b", "a", "a", "new", "b"}) {
		t.Fatalf("lookup calls = %v", recorder.calls)
	}
	modes := make([]fieldvalue.WriteMode, len(rows))
	for index := range rows {
		modes[index], _ = lookup.mode(index, key)
	}
	if want := []fieldvalue.WriteMode{
		fieldvalue.Update, fieldvalue.Update, fieldvalue.Update, fieldvalue.Insert, fieldvalue.Insert, fieldvalue.Update,
	}; !reflect.DeepEqual(modes, want) {
		t.Fatalf("modes = %v, want %v", modes, want)
	}

	// Composite keys are passed through untouched, never compared or merged.
	json := importDefinition(t, v2.LogicalJSON)
	composite := map[string]any{"code": "a", "tags": []any{"x"}}
	write, err := normalizeImportedCell(ctx, service.kernel, json, composite)
	if err != nil || !write.Write || !write.Present {
		t.Fatalf("composite key: write=%+v err=%v", write, err)
	}
	recorder = &recordingMatcher{}
	service.matcher = recorder.match
	rows = []Row{{Values: map[string]any{key: composite}}, {Values: map[string]any{key: composite}}}
	if _, err := service.matchUpsertRows(ctx, "tbl", json, key, rows); err != nil {
		t.Fatal(err)
	}
	if len(recorder.calls) != 1 || !reflect.DeepEqual(recorder.calls[0], []any{write.ProductValue, write.ProductValue}) {
		t.Fatalf("composite lookups = %v", recorder.calls)
	}

	// Without usable keys nothing reaches the lookup at all.
	recorder = &recordingMatcher{}
	service.matcher = recorder.match
	lookup, err = service.matchUpsertRows(ctx, "tbl", text, key, []Row{
		{Values: map[string]any{key: nil}}, {Values: map[string]any{}},
	})
	if err != nil || len(recorder.calls) != 0 || !reflect.DeepEqual(lookup.counts, []int{0, 0}) {
		t.Fatalf("no-key rows: calls=%v counts=%v err=%v", recorder.calls, lookup.counts, err)
	}
	// A matcher answer that does not cover every key is an error, never a guess.
	service.matcher = func(context.Context, string, string, []any) ([]int, error) {
		return []int{1}, nil
	}
	if _, err := service.matchUpsertRows(ctx, "tbl", text, key, rows[:2]); err == nil {
		t.Fatal("incomplete match counts were accepted")
	}
	service.matcher = func(context.Context, string, string, []any) ([]int, error) {
		return nil, context.DeadlineExceeded
	}
	if _, err := service.matchUpsertRows(ctx, "tbl", text, key, rows[:1]); err != context.DeadlineExceeded {
		t.Fatalf("lookup error = %v", err)
	}
}

func TestUpsertPreviewRejectsUnmatchableRequests(t *testing.T) {
	service := &Service{kernel: fieldvalue.New(), matcher: func(context.Context, string, string, []any) ([]int, error) {
		t.Fatal("create_only previews must not look up keys")
		return nil, nil
	}}
	text := importDefinition(t, v2.LogicalText)
	byReference := map[string]v2.FieldDefinition{text.Identity.PhysicalName: text}
	base := Request{Mode: ModeUpsert, UpsertKey: text.Identity.PhysicalName, TableID: "tbl"}
	for _, test := range []struct {
		name string
		edit func(*Request)
	}{
		{name: "missing key", edit: func(request *Request) { request.UpsertKey = "" }},
		{name: "unknown key", edit: func(request *Request) { request.UpsertKey = "f_unknown" }},
		{name: "unknown mode", edit: func(request *Request) { request.Mode = "sideways" }},
	} {
		request := base
		request.Rows = []Row{{Values: map[string]any{}}}
		test.edit(&request)
		if _, upsert, err := service.upsertKey(request, byReference); err == nil || upsert {
			t.Fatalf("%s: expected a request error", test.name)
		}
	}
	for _, mode := range []string{"", ModeCreateOnly} {
		createOnly := base
		createOnly.Mode = mode
		createOnly.Rows = []Row{{Values: map[string]any{}}}
		if _, upsert, err := service.upsertKey(createOnly, byReference); err != nil || upsert {
			t.Fatalf("mode %q: upsert=%v err=%v", mode, upsert, err)
		}
	}
	withoutMatcher := &Service{kernel: fieldvalue.New()}
	request := base
	request.Rows = []Row{{Values: map[string]any{}}}
	if _, upsert, err := withoutMatcher.upsertKey(request, byReference); err == nil || upsert {
		t.Fatal("upsert without a key matcher must be rejected")
	}
	// Explicit row modes are validated the same way for every request mode.
	for _, mode := range []fieldvalue.WriteMode{"", fieldvalue.Insert, fieldvalue.Update} {
		if _, err := rowMode(Row{Mode: mode}); err != nil {
			t.Fatalf("row mode %q: %v", mode, err)
		}
	}
	if _, err := rowMode(Row{Mode: "upsert"}); err == nil {
		t.Fatal("unknown row mode was accepted")
	}
}
