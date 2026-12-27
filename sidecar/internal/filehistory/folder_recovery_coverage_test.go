package filehistory

import (
	"encoding/json"
	"errors"
	"github.com/vibetable/vibetable/sidecar/internal/objectrepo"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
	"os"
	"path/filepath"
	"testing"
)

func TestMaterializationJournalRejectsAmbiguousRecoveryOperation(t *testing.T) {
	f := newTopologyFixture(t)
	first := f.importFile(t, testDocumentOne, "current.txt")
	m := f.materializer
	op := materializerOperation{Path: "published.txt", MoveFrom: "current.txt", Size: first.Revision.Size, ContentHash: first.Revision.ContentHash}
	if err := m.prepare(t.Context(), writecoordinator.WriteIntent{Token: f.token, MutationRevision: 14}, []materializerOperation{op}); err != nil {
		t.Fatal(err)
	}
	journal, found, err := m.loadJournal()
	if err != nil || !found {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		modify func(*materializerOperation)
	}{
		{"move also requests a replacement", func(o *materializerOperation) { o.Desired = true }},
		{"exclusive creation names another staging slot", func(o *materializerOperation) {
			o.MoveFrom = ""
			o.ExclusiveCreate = true
			o.Desired = true
			o.Stage = "stage-000001"
			o.ObjectID = string(first.Revision.ObjectID)
		}},
		{"replacement names another staging slot", func(o *materializerOperation) {
			o.MoveFrom = ""
			o.Desired = true
			o.Stage = "stage-000001"
			o.ObjectID = string(first.Revision.ObjectID)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			damaged := journal
			damaged.Operations = append([]materializerOperation(nil), journal.Operations...)
			tc.modify(&damaged.Operations[0])
			if err := m.writeJournal(damaged); err != nil {
				t.Fatal(err)
			}
			if err := m.Recover(CurrentHead{}, false); !errors.Is(err, ErrMaterializerCorrupt) {
				t.Fatal(err)
			}
			assertMaterializedContent(t, m.filesRoot, op.Path, "first")
			if _, err := os.Stat(m.journalPath); err != nil {
				t.Fatalf("journal evidence: %v", err)
			}
		})
	}
	if err := m.writeJournal(journal); err != nil {
		t.Fatal(err)
	}
	if err := m.Recover(CurrentHead{}, false); err != nil {
		t.Fatal(err)
	}
	assertMaterializedContent(t, m.filesRoot, op.MoveFrom, "first")
}

func TestMoveSourceChangesAfterStaging(t *testing.T) {
	for _, scenario := range []string{"missing original", "occupied claim", "missing stage", "hard link stage unavailable", "missing source during stage", "user replaces folder", "missing import stage"} {
		t.Run(scenario, func(t *testing.T) {
			f := newTopologyFixture(t)
			first := f.importFile(t, testDocumentOne, "from.txt")
			m := f.materializer
			transaction := filepath.Join(m.journalRoot, "txn-fixture")
			if err := os.Mkdir(transaction, 0700); err != nil {
				t.Fatal(err)
			}
			op := materializerOperation{Path: "out/to.txt", MoveFrom: "from.txt", Size: first.Revision.Size, ContentHash: first.Revision.ContentHash}
			source := filepath.Join(m.filesRoot, op.MoveFrom)
			stage := moveSlot(transaction, 0, "stage")
			claim := moveSlot(transaction, 0, "claim")
			if scenario == "hard link stage unavailable" {
				if err := os.Mkdir(stage, 0700); err != nil {
					t.Fatal(err)
				}
				if err := m.stageMove(transaction, 0, op); !errors.Is(err, ErrExclusiveMoveUnavailable) {
					t.Fatal(err)
				}
				assertMaterializedContent(t, m.filesRoot, op.MoveFrom, "first")
				return
			}
			if scenario == "missing source during stage" {
				if err := os.Rename(source, source+".moved"); err != nil {
					t.Fatal(err)
				}
				if err := m.stageMove(transaction, 0, op); !errors.Is(err, ErrPathStale) {
					t.Fatal(err)
				}
				assertMaterializedContent(t, m.filesRoot, "from.txt.moved", "first")
				return
			}
			if scenario == "missing import stage" {
				journal := materializerJournal{Operations: []materializerOperation{{Path: op.Path, Desired: true, ExclusiveCreate: true, Stage: "stage-000000"}}}
				if err := m.apply(transaction, journal); !errors.Is(err, os.ErrNotExist) {
					t.Fatal(err)
				}
				assertMaterializedContent(t, m.filesRoot, op.MoveFrom, "first")
				return
			}
			if err := m.stageMove(transaction, 0, op); err != nil {
				t.Fatal(err)
			}
			switch scenario {
			case "missing original":
				if err := os.Rename(source, source+".moved"); err != nil {
					t.Fatal(err)
				}
			case "occupied claim":
				if err := os.WriteFile(claim, []byte("occupied"), 0600); err != nil {
					t.Fatal(err)
				}
			case "missing stage":
				if err := os.Remove(stage); err != nil {
					t.Fatal(err)
				}
			case "user replaces folder":
				if err := os.WriteFile(filepath.Join(m.filesRoot, "out"), []byte("untracked"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if err := m.apply(transaction, materializerJournal{Operations: []materializerOperation{op}}); err == nil {
				t.Fatal("expected interrupted move")
			}
			switch scenario {
			case "missing stage":
				if err := m.undoMove(transaction, 0, op); err != nil {
					t.Fatal(err)
				}
			case "missing original":
				assertMaterializedContent(t, m.filesRoot, "from.txt.moved", "first")
				return
			case "occupied claim":
				assertMaterializedContent(t, transaction, filepath.Base(claim), "occupied")
			case "user replaces folder":
				assertMaterializedContent(t, m.filesRoot, "out", "untracked")
			}
			assertMaterializedContent(t, m.filesRoot, op.MoveFrom, "first")
		})
	}
}

func TestMoveRecoveryPreservesCompetingUndoAndDestinationNames(t *testing.T) {
	f := newTopologyFixture(t)
	first := f.importFile(t, testDocumentOne, "from.txt")
	m := f.materializer
	op := materializerOperation{Path: "to.txt", MoveFrom: "from.txt", Size: first.Revision.Size, ContentHash: first.Revision.ContentHash}
	if err := m.prepare(t.Context(), writecoordinator.WriteIntent{Token: f.token, MutationRevision: 13}, []materializerOperation{op}); err != nil {
		t.Fatal(err)
	}
	j, _, err := m.loadJournal()
	if err != nil {
		t.Fatal(err)
	}
	txn, err := m.transactionPath(j.Transaction)
	if err != nil {
		t.Fatal(err)
	}
	undo := moveSlot(txn, 0, "undo")
	target := filepath.Join(m.filesRoot, op.Path)
	if err := os.WriteFile(undo, []byte("competing edit"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := m.Recover(CurrentHead{}, false); err == nil {
		t.Fatal("recovery overwrote undo evidence")
	}
	assertMaterializedContent(t, m.filesRoot, "to.txt", "first")
	if err := os.Rename(target, target+".saved"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("independent edit"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := m.Recover(CurrentHead{}, false); err == nil {
		t.Fatal("recovery overwrote independent edit")
	}
	assertMaterializedContent(t, txn, filepath.Base(undo), "competing edit")
	assertMaterializedContent(t, m.filesRoot, "to.txt", "independent edit")
	if err := os.Rename(target, target+".edited"); err != nil {
		t.Fatal(err)
	}
	if err := m.Recover(CurrentHead{}, false); err != nil {
		t.Fatal(err)
	}
	assertMaterializedContent(t, m.filesRoot, "to.txt", "competing edit")
	assertMaterializedContent(t, m.filesRoot, "from.txt", "first")
}

func TestFolderTopologyRejectsInvalidSnapshotBeforeRestoring(t *testing.T) {
	f := newTopologyFixture(t)
	first := f.importFile(t, testDocumentOne, "base.txt")
	second := f.importFile(t, testDocumentTwo, "other.txt")
	record, err := f.repository.GetManifest(t.Context(), second.Root)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		damage func(*rootPayload)
	}{
		{"duplicate folders by case", func(p *rootPayload) { p.Folders = []string{"archive", "ARCHIVE"} }},
		{"file blocks folder parent", func(p *rootPayload) { p.Folders = []string{"base.txt/child"} }},
		{"duplicate document path", func(p *rootPayload) { p.Documents[1].RelativePath = p.Documents[0].RelativePath }},
		{"duplicate local sequence", func(p *rootPayload) {
			p.Documents[0].Revisions[0].LocalSequence = uint64Pointer(1)
			p.Documents[1].Revisions[0].LocalSequence = uint64Pointer(1)
		}},
		{"revision size disagrees with stored object", func(p *rootPayload) { p.Documents[0].Revisions[0].Size++ }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var payload rootPayload
			if err := json.Unmarshal(record.Payload, &payload); err != nil {
				t.Fatal(err)
			}
			tc.damage(&payload)
			raw, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}
			receipt, err := f.repository.Commit(t.Context(), objectrepo.CommitRequest{Authority: f.token.Authority(), Manifests: []objectrepo.ManifestInput{{Name: "corrupt-snapshot", Labels: record.Labels, Payload: raw}}})
			if err != nil {
				t.Fatal(err)
			}
			if _, err = f.service.PreviewSnapshotRestore(t.Context(), receipt.Manifests["corrupt-snapshot"]); !errors.Is(err, ErrStateCorrupt) {
				t.Fatal(err)
			}
			root, _ := f.service.Head()
			if root != second.Root {
				t.Fatal("corrupt snapshot changed checkout")
			}
			assertMaterializedContent(t, f.materializer.filesRoot, first.Document.RelativePath, "first")
		})
	}
}
