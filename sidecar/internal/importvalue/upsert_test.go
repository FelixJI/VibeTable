package importvalue

import (
	"context"
	"reflect"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/fieldvalue"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
)

func TestUpsertPreviewMatchesRowsByNormalizedKey(t *testing.T) {
	ctx := context.Background()
	service := &Service{kernel: fieldvalue.New()}
	text := importDefinition(t, v2.LogicalText)
	key := text.Identity.PhysicalName
	var lookups []any
	service.matcher = func(_ context.Context, _, field string, value any) (int, error) {
		if field != key {
			t.Fatalf("lookup field = %q, want %q", field, key)
		}
		lookups = append(lookups, value)
		switch value {
		case "known":
			return 1, nil
		case "dup":
			return 2, nil
		}
		return 0, nil
	}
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
		mode, diagnostic, err := service.matchUpsertRow(ctx, "tbl", text, key, Row{Values: test.values})
		code := ""
		if diagnostic != nil {
			if diagnostic.Field != key {
				t.Fatalf("%s: diagnostic field = %q", test.name, diagnostic.Field)
			}
			code = diagnostic.Code
		}
		if err != nil || mode != test.mode || code != test.diagnostic {
			t.Fatalf("%s: mode=%s diagnostic=%q err=%v", test.name, mode, code, err)
		}
	}
	// Only rows with a usable key reach the lookup.
	if !reflect.DeepEqual(lookups, []any{"known", "new", "dup"}) {
		t.Fatalf("lookups = %v", lookups)
	}

	// The lookup uses the normalized value, so CSV-shaped keys match like apply.
	number := importDefinition(t, v2.LogicalNumber)
	lookups = nil
	for _, test := range []struct {
		raw        any
		lookup     any
		diagnostic string
	}{
		{raw: "1,001", lookup: float64(1001)},
		{raw: "not a number"},
		{raw: "", diagnostic: "import_upsert_key_missing"},
	} {
		_, diagnostic, err := service.matchUpsertRow(ctx, "tbl", number, key, Row{Values: map[string]any{key: test.raw}})
		if err != nil {
			t.Fatal(err)
		}
		code := ""
		if diagnostic != nil {
			code = diagnostic.Code
		}
		if code != test.diagnostic {
			t.Fatalf("%q: diagnostic = %q, want %q", test.raw, code, test.diagnostic)
		}
		if test.lookup != nil && (len(lookups) == 0 || lookups[len(lookups)-1] != test.lookup) {
			t.Fatalf("%q: lookup = %v, want %v", test.raw, lookups, test.lookup)
		}
	}
	if len(lookups) != 1 {
		t.Fatalf("number lookups = %v", lookups)
	}
	// An empty text key is a literal value, exactly like apply treats it.
	lookups = nil
	if _, diagnostic, err := service.matchUpsertRow(ctx, "tbl", text, key, Row{Values: map[string]any{key: ""}}); err != nil || diagnostic != nil {
		t.Fatalf("empty text key: diagnostic=%v err=%v", diagnostic, err)
	}
	if !reflect.DeepEqual(lookups, []any{""}) {
		t.Fatalf("empty text key lookups = %v", lookups)
	}
}

func TestUpsertPreviewRejectsUnmatchableRequests(t *testing.T) {
	service := &Service{kernel: fieldvalue.New(), matcher: func(context.Context, string, string, any) (int, error) {
		t.Fatal("create_only previews must not look up keys")
		return 0, nil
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
}
