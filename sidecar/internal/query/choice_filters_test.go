package query_test

import (
	"database/sql"
	"slices"
	"testing"

	"github.com/pocketbase/dbx"
	"github.com/vibetable/vibetable/sidecar/internal/query"
)

func TestChoiceFiltersMatchStoredOptionsAndRelationMembers(t *testing.T) {
	conn, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	conn.SetMaxOpenConns(1)
	db := dbx.NewFromDB(conn, "sqlite")
	_, err = db.NewQuery(`CREATE TABLE orders (id TEXT PRIMARY KEY, state TEXT, tags TEXT, owners TEXT);
		INSERT INTO orders VALUES
		('a','key-7','["key-7","key-9"]','["org-12"]'),
		('b','key-9','["key-9"]','["org-1","org-2"]'),
		('c','key-7','[]','[]');`).Execute()
	if err != nil {
		t.Fatal(err)
	}
	options := []query.EnumValueDescriptor{{Value: 7, StorageValue: "key-7"}, {Value: 9, StorageValue: "key-9"}}
	descriptor := query.TableDescriptor{TableID: "orders", PhysicalName: "orders", PrimaryKey: "id",
		Fields: map[string]query.FieldDescriptor{
			"id":     {PhysicalName: "id", Type: query.FieldTypeText},
			"state":  {PhysicalName: "state", Type: query.FieldTypeText, Enum: &query.EnumDescriptor{Options: options}},
			"tags":   {PhysicalName: "tags", Type: query.FieldTypeJSON, Enum: &query.EnumDescriptor{Multiple: true, Options: options}},
			"owners": {PhysicalName: "owners", Type: query.FieldTypeMultiRelation},
		},
	}
	for _, tc := range []struct {
		name  string
		field string
		op    query.Operator
		value any
		ids   []string
	}{
		{"typed select equality", "state", query.OperatorEqual, 7, []string{"a", "c"}},
		{"typed select exclusion", "state", query.OperatorNotEqual, 7, []string{"b"}},
		{"select membership with repeated option", "state", query.OperatorIn, []any{9, 7, 7}, []string{"a", "b", "c"}},
		{"multi-select matches stored member", "tags", query.OperatorContains, 7, []string{"a"}},
		{"relation matches whole key", "owners", query.OperatorEqual, "org-1", []string{"b"}},
		{"relation exclusion includes empty collection", "owners", query.OperatorNotEqual, "org-1", []string{"a", "c"}},
		{"any matching relation", "owners", query.OperatorIn, []any{"org-12", "org-2"}, []string{"a", "b"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			plan, err := query.Compile(descriptor, query.TableQuery{Filters: []query.FilterExpression{
				{Field: tc.field, Operator: tc.op, Value: tc.value},
			}})
			if err != nil {
				t.Fatal(err)
			}
			var rows []dbx.NullStringMap
			if err := db.NewQuery(plan.SQL).Bind(dbx.Params(plan.Params)).All(&rows); err != nil {
				t.Fatal(err)
			}
			var ids []string
			for _, row := range rows {
				ids = append(ids, row["id"].String)
			}
			if !slices.Equal(ids, tc.ids) {
				t.Fatalf("matched %v; want %v", ids, tc.ids)
			}
		})
	}
	for _, invalid := range []query.FilterExpression{
		{Field: "state", Operator: query.OperatorEqual, Value: "7"},
		{Field: "tags", Operator: query.OperatorContains, Value: "key-7"},
		{Field: "state", Operator: query.OperatorIn, Value: []any{7, "unknown"}},
	} {
		_, err := query.Compile(descriptor, query.TableQuery{Filters: []query.FilterExpression{invalid}})
		assertProductError(t, err, "query.filter.invalid_value")
	}
}
