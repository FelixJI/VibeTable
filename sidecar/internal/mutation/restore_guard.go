package mutation

import (
	"maps"

	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
)

type restoreValue struct {
	original any
	// Unlike a cache refresh, an automatic update time must be explained by a
	// committed write in this chain. Check the latest such timestamp as well.
	updatedAt string
}

// BindRestore binds a server-owned inverse to the row just committed. Keep
// generated values only for checking the original receipt's digest.
func (op *Operation) BindRestore(row AffectedRow, computed map[string]any, fields []v2.FieldDefinition) {
	op.ExpectedRevision, op.ExpectedDigest = &row.Revision, &row.Digest
	op.restoreComputed = nil
	if len(computed) == 0 {
		return
	}
	for _, field := range fields {
		name := field.Identity.PhysicalName
		value, ok := computed[name]
		if !ok {
			continue
		}
		snapshot := restoreValue{original: value}
		switch field.LogicalType {
		case v2.LogicalFormula, v2.LogicalLookup:
			// Derived caches can refresh without an edit or a row revision.
		case v2.LogicalAutoDate:
			stamp, ok := value.(string)
			if field.AutoDate == nil || field.AutoDate.Role != "updatedAt" || !ok || stamp == "" {
				continue
			}
			snapshot.updatedAt = stamp
		default:
			continue
		}
		if op.restoreComputed == nil {
			op.restoreComputed = make(map[string]restoreValue)
		}
		op.restoreComputed[name] = snapshot
	}
}

func (op Operation) HasRestoreComputed() bool {
	return len(op.restoreComputed) > 0
}

// AdvanceRestore keeps the original digest and all business inputs fixed.
func (op *Operation) AdvanceRestore(row AffectedRow, computed map[string]any) {
	for name, value := range op.restoreComputed {
		if value.updatedAt != "" {
			stamp, ok := computed[name].(string)
			if !ok || stamp == "" {
				return
			}
			value.updatedAt = stamp
			op.restoreComputed[name] = value
		}
	}
	op.ExpectedRevision = &row.Revision
}

// Never mutate the live image used by writes and audit.
func (op Operation) guardImage(before map[string]any) map[string]any {
	if !op.HasRestoreComputed() || before == nil || op.Kind != OperationUpdate ||
		op.ExpectedRevision == nil || op.ExpectedDigest == nil {
		return before
	}
	image := maps.Clone(before)
	for name, value := range op.restoreComputed {
		if value.updatedAt == "" || before[name] == value.updatedAt {
			image[name] = value.original
		}
	}
	return image
}
