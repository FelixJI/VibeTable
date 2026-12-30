package fieldprojection

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"time"

	pbtypes "github.com/pocketbase/pocketbase/tools/types"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
)

type Descriptor struct {
	Definition v2.FieldDefinition
}

func (descriptor Descriptor) ProductValue(physical map[string]any) any {
	definition := descriptor.Definition
	if definition.Value.Presence.Mode == v2.PresenceCompanion {
		present, _ := physical[definition.Value.Presence.PhysicalName].(bool)
		if !present {
			return nil
		}
	}
	value, exists := physical[definition.Identity.PhysicalName]
	if !exists || value == nil {
		return nil
	}
	if definition.LogicalType == v2.LogicalMultiSelect {
		value = MultiSelectValue(value)
	}
	if text, ok := value.(string); ok && text == "" {
		// The provider also represents empty file and many-relation values as empty text.
		if definition.LogicalType == v2.LogicalFile || (definition.LogicalType == v2.LogicalRelation &&
			definition.Relation != nil && definition.Relation.Cardinality == "many") {
			return []any{}
		}
	}
	switch typed := value.(type) {
	case pbtypes.DateTime:
		if definition.LogicalType == v2.LogicalDate {
			return typed.Time().Format("2006-01-02")
		}
		if definition.LogicalType == v2.LogicalAutoDate {
			// PocketBase keeps sub-millisecond precision in the saved record
			// only until it is reloaded. Both row guards must see the stored value.
			return typed.Time().UTC().Truncate(time.Millisecond).Format(time.RFC3339Nano)
		}
		if definition.LogicalType == v2.LogicalDateTime {
			return typed.Time().UTC().Format(time.RFC3339Nano)
		}
	}
	return clone(value, definition.LogicalType == v2.LogicalJSON)
}

// MultiSelectValue also accepts the scalar representation used by PocketBase
// and by historical row images captured when the storage limit was one.
func MultiSelectValue(value any) any {
	if text, ok := value.(string); ok {
		if text == "" {
			return []any{}
		}
		return []any{text}
	}
	return value
}

func (descriptor Descriptor) Blank(physical map[string]any) bool {
	return descriptor.ProductValue(physical) == nil
}

func (descriptor Descriptor) UniqueKey(physical map[string]any) (string, bool, error) {
	value := descriptor.ProductValue(physical)
	if value == nil {
		return "", false, nil
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return "", false, fmt.Errorf("encode unique field value: %w", err)
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), true, nil
}

func ProductRow(
	definitions []v2.FieldDefinition,
	physical map[string]any,
) map[string]any {
	result := make(map[string]any, len(definitions))
	for _, definition := range definitions {
		if definition.Lifecycle.State != v2.LifecycleActive {
			continue
		}
		result[definition.Identity.FieldID] = (Descriptor{Definition: definition}).ProductValue(physical)
	}
	return result
}

func clone(value any, exactJSON bool) any {
	raw, err := json.Marshal(value)
	if err != nil {
		return nil
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	if exactJSON {
		decoder.UseNumber()
	}
	var decoded any
	if err := decoder.Decode(&decoded); err != nil {
		return nil
	}
	return decoded
}
