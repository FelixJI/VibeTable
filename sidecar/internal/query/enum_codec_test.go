package query

import "testing"

func TestDecodeMultipleEnumKeepsExplicitEmptyValueTypedAsCollection(t *testing.T) {
	t.Parallel()
	descriptor := &EnumDescriptor{Multiple: true}
	for _, stored := range []any{"", []byte{}} {
		value, ok := decodeEnumValue(descriptor, stored).([]any)
		if !ok || len(value) != 0 {
			t.Fatalf("decode empty multi-enum %#v = %#v", stored, value)
		}
	}
}

func TestDecodeMultipleEnumKeepsScalarStoredOptionAsCollection(t *testing.T) {
	t.Parallel()
	descriptor := &EnumDescriptor{Multiple: true, Options: []EnumValueDescriptor{
		{StorageValue: "opt_only", Value: "only"},
	}}
	for _, tc := range []struct {
		stored any
		want   any
	}{
		{"opt_only", "only"},
		{[]byte("opt_only"), "only"},
		{[]byte("opt_unknown"), "opt_unknown"},
	} {
		value, ok := decodeEnumValue(descriptor, tc.stored).([]any)
		if !ok || len(value) != 1 || value[0] != tc.want {
			t.Fatalf("decode scalar multi-enum %#v = %#v, want [%#v]", tc.stored, value, tc.want)
		}
	}
}
