package mutation

import (
	"encoding/json"
	"testing"

	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
)

func TestRestoreGuardOnlyFreezesGeneratedValuesWithinTheServerPlan(t *testing.T) {
	var formula, updated, created, title v2.FieldDefinition
	formula.LogicalType, formula.Identity.PhysicalName = v2.LogicalFormula, "minute"
	updated.LogicalType, updated.Identity.PhysicalName = v2.LogicalAutoDate, "updated"
	updated.AutoDate = &v2.AutoDateSpec{Role: "updatedAt"}
	created.LogicalType, created.Identity.PhysicalName = v2.LogicalAutoDate, "created"
	created.AutoDate = &v2.AutoDateSpec{Role: "createdAt"}
	title.LogicalType, title.Identity.PhysicalName = v2.LogicalText, "title"
	id := "contract"
	op := Operation{Kind: OperationUpdate, RecordID: &id, Values: map[string]any{"title": "old"}}
	written := AffectedRow{RecordID: id, Revision: "row_0002", Digest: "original"}
	op.BindRestore(written, map[string]any{"minute": 1, "updated": "first", "created": "original", "title": "written"},
		[]v2.FieldDefinition{formula, updated, created, title})
	restored := AffectedRow{RecordID: id, Revision: "row_0004", Digest: "after"}
	op.AdvanceRestore(restored, nil)
	if *op.ExpectedRevision != written.Revision {
		t.Fatal("missing update time advanced the earlier ticket")
	}
	op.AdvanceRestore(restored, map[string]any{"updated": "last"})
	current := map[string]any{"minute": 2, "updated": "last", "created": "different", "title": "newer"}
	check := op.guardImage(current)
	if check["minute"] != 1 || check["updated"] != "first" || check["title"] != "newer" || check["created"] != "different" ||
		current["minute"] != 2 || current["updated"] != "last" || *op.ExpectedDigest != written.Digest {
		t.Fatalf("guard = %v, record = %v", check, current)
	}
	current["updated"] = "external"
	if op.guardImage(current)["updated"] != "external" {
		t.Fatal("unrelated update time was hidden")
	}
	raw, err := json.Marshal(op)
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(raw, &op); err != nil {
		t.Fatal(err)
	}
	if op.HasRestoreComputed() || op.guardImage(current)["minute"] != 2 {
		t.Fatal("wire operation inherited server-only values")
	}
}
