package filehistory

import (
	"errors"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
	"os"
	"path/filepath"
	"testing"
)

type topologyFixture struct {
	historyFixture
	materializer *Materializer
}

func newTopologyFixture(t *testing.T) topologyFixture {
	t.Helper()
	history := newHistoryFixture(t)
	root := t.TempDir()
	materializer, err := OpenMaterializer(filepath.Join(root, "files"), filepath.Join(root, "journal"), history.repository)
	if err != nil {
		t.Fatal(err)
	}
	history.service.materializer = materializer
	return topologyFixture{history, materializer}
}

func (f topologyFixture) importFile(t *testing.T, id, name string) SaveResult {
	t.Helper()
	saved, err := f.save(t.Context(), SaveRequest{CreateOnly: true, Token: f.token, DocumentID: id, Path: name, Kind: RevisionFormal, Content: []byte("first")})
	if err != nil {
		t.Fatal(err)
	}
	return saved
}

func TestOrganizePreconditionsLeaveBatchAndHeadUntouched(t *testing.T) {
	f := newTopologyFixture(t)
	first := f.importFile(t, testDocumentOne, "in/doc.txt")
	second := f.importFile(t, testDocumentTwo, "other.txt")
	if err := f.service.Organize(t.Context(), f.token, "in", nil); err != nil {
		t.Fatal(err)
	}
	before, _ := f.service.Head()
	item := MoveEntry{DocumentID: testDocumentOne, ExpectedRevisionID: first.Revision.RevisionID, ExpectedPath: "in/doc.txt"}
	for _, tc := range []struct {
		name, folder string
		entries      []MoveEntry
		want         error
	}{
		{"empty request", "", nil, ErrPathInvalid},
		{"invalid folder", "bad:name", nil, ErrPathInvalid},
		{"too many documents", "out", make([]MoveEntry, 501), ErrResourceLimit},
		{"destination is a file", "other.txt", nil, ErrPathConflict},
		{"duplicate ID", "out", []MoveEntry{item, item}, ErrRevisionConflict},
		{"unknown active document", "out", []MoveEntry{item, {DocumentID: testClaimID, ExpectedRevisionID: second.Revision.RevisionID, ExpectedPath: "absent"}}, ErrDocumentNotFound},
		{"effective revision changed", "out", []MoveEntry{item, {DocumentID: testDocumentTwo, ExpectedRevisionID: first.Revision.RevisionID, ExpectedPath: "other.txt"}}, ErrRevisionConflict},
		{"move into current folder", "in", []MoveEntry{item}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := f.service.Organize(t.Context(), f.token, tc.folder, tc.entries)
			if !errors.Is(err, tc.want) {
				t.Fatalf("got %v, want %v", err, tc.want)
			}
			got, _ := f.service.Head()
			if got != before {
				t.Fatal("rejected or no-op batch changed the root")
			}
			assertMaterializedContent(t, f.materializer.filesRoot, "in/doc.txt", "first")
			assertMaterializedContent(t, f.materializer.filesRoot, "other.txt", "first")
		})
	}
	_, err := f.save(t.Context(), SaveRequest{CreateOnly: true, Token: f.token, DocumentID: testDocumentOne, Path: "new.txt", Kind: RevisionFormal, Content: []byte("replacement")})
	if !errors.Is(err, ErrPathConflict) {
		t.Fatalf("duplicate import: %v", err)
	}
	if got, _ := f.service.Head(); got != before {
		t.Fatal("duplicate import modified head")
	}
}

func TestTopologyPlanRequiresOneNewActiveIdentity(t *testing.T) {
	f := newTopologyFixture(t)
	doc := f.importFile(t, testDocumentOne, "first.txt").Document
	other := doc
	other.DocumentID = testDocumentTwo
	other.RelativePath = "second.txt"
	missing := other
	missing.EffectiveRevisionID = testClaimID
	deleted := other
	deleted.Status = DocumentDeleted
	for _, tc := range []struct {
		name          string
		current, next map[string]Document
	}{
		{"no new identity", map[string]Document{doc.DocumentID: doc}, map[string]Document{doc.DocumentID: doc}},
		{"multiple new identities", nil, map[string]Document{doc.DocumentID: doc, other.DocumentID: other}},
		{"missing effective revision", nil, map[string]Document{other.DocumentID: missing}},
		{"inactive identity", nil, map[string]Document{other.DocumentID: deleted}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := f.materializer.prepareImport(t.Context(), writecoordinator.WriteIntent{}, tc.current, tc.next); !errors.Is(err, ErrStateCorrupt) {
				t.Fatal(err)
			}
			if _, found, err := f.materializer.loadJournal(); err != nil || found {
				t.Fatal("invalid plan opened a journal", err)
			}
		})
	}
	if err := f.materializer.prepareMoves(t.Context(), writecoordinator.WriteIntent{}, map[string]Document{doc.DocumentID: missing}, map[string]Document{doc.DocumentID: doc}); !errors.Is(err, ErrStateCorrupt) {
		t.Fatal(err)
	}
}

func TestMoveRecoveryRestoresClaimOnlyWhenSourceNameIsVacant(t *testing.T) {
	f := newTopologyFixture(t)
	first := f.importFile(t, testDocumentOne, "from.txt")
	next := first.Document
	next.RelativePath = "archive/to.txt"
	op := materializerOperation{Path: next.RelativePath, MoveFrom: "from.txt", Size: first.Revision.Size, ContentHash: first.Revision.ContentHash}
	intent := writecoordinator.WriteIntent{Token: f.token, MutationRevision: 12}
	if err := f.materializer.prepare(t.Context(), intent, []materializerOperation{op}); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(f.materializer.filesRoot, op.MoveFrom)
	if err := os.WriteFile(source, []byte("new occupant"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := f.materializer.Recover(CurrentHead{}, false); err == nil {
		t.Fatal("occupied source must keep claim and journal")
	}
	if _, found, err := f.materializer.loadJournal(); err != nil || !found {
		t.Fatal("recovery lost journal", err)
	}
	assertMaterializedContent(t, f.materializer.filesRoot, op.MoveFrom, "new occupant")
	if err := os.Rename(source, source+".saved"); err != nil {
		t.Fatal(err)
	}
	if err := f.materializer.Recover(CurrentHead{}, false); err != nil {
		t.Fatal(err)
	}
	assertMaterializedContent(t, f.materializer.filesRoot, op.MoveFrom, "first")
	if _, err := os.Stat(filepath.Join(f.materializer.filesRoot, op.Path)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("uncommitted move survived", err)
	}
	if _, found, err := f.materializer.loadJournal(); err != nil || found {
		t.Fatal("journal remained after recovery", err)
	}
}

func TestImportRecoveryRetainsUnknownPublication(t *testing.T) {
	for _, tc := range []string{"pin unavailable", "target removed", "captured edit with new occupant"} {
		t.Run(tc, func(t *testing.T) {
			f := newTopologyFixture(t)
			first := f.importFile(t, testDocumentOne, "source.txt")
			op := materializerOperation{Path: "imported.txt", Desired: true, ExclusiveCreate: true, ObjectID: string(first.Revision.ObjectID), Size: first.Revision.Size, ContentHash: first.Revision.ContentHash}
			if err := f.materializer.prepare(t.Context(), writecoordinator.WriteIntent{Token: f.token, MutationRevision: 13}, []materializerOperation{op}); err != nil {
				t.Fatal(err)
			}
			journal, found, err := f.materializer.loadJournal()
			if err != nil || !found {
				t.Fatal(err)
			}
			tx, err := f.materializer.transactionPath(journal.Transaction)
			if err != nil {
				t.Fatal(err)
			}
			target := filepath.Join(f.materializer.filesRoot, op.Path)
			switch tc {
			case "pin unavailable":
				if err := os.Remove(moveSlot(tx, 0, "pin")); err != nil {
					t.Fatal(err)
				}
				if err := f.materializer.Recover(CurrentHead{}, false); !errors.Is(err, ErrImportRecoveryRequired) {
					t.Fatal(err)
				}
				assertMaterializedContent(t, f.materializer.filesRoot, op.Path, "first")
			case "target removed":
				if err := os.Remove(target); err != nil {
					t.Fatal(err)
				}
				if err := f.materializer.Recover(CurrentHead{}, false); err != nil {
					t.Fatal(err)
				}
				if _, found, err := f.materializer.loadJournal(); found || err != nil {
					t.Fatal(err)
				}
			case "captured edit with new occupant":
				undo := moveSlot(tx, 0, "undo")
				if err := os.Rename(target, undo); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(undo, []byte("edited"), 0600); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(target, []byte("new occupant"), 0600); err != nil {
					t.Fatal(err)
				}
				if err := f.materializer.Recover(CurrentHead{}, false); !errors.Is(err, ErrImportRecoveryRequired) {
					t.Fatal(err)
				}
				assertMaterializedContent(t, f.materializer.filesRoot, op.Path, "new occupant")
				if err := os.Rename(target, target+".saved"); err != nil {
					t.Fatal(err)
				}
				if err := f.materializer.Recover(CurrentHead{}, false); err != nil {
					t.Fatal(err)
				}
				assertMaterializedContent(t, f.materializer.filesRoot, op.Path, "edited")
			}
		})
	}
}

func TestFolderTopologyProtectsImplicitDirectoryAndAllowsVacatedName(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := t.Context()
	first, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "draft/report", Kind: RevisionFormal, Content: []byte("ours")})
	if err != nil {
		t.Fatal(err)
	}
	child, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentTwo, Path: "report/child.txt", Kind: RevisionFormal, Content: []byte("child")})
	if err != nil {
		t.Fatal(err)
	}
	entries := []MoveEntry{{DocumentID: testDocumentOne, ExpectedPath: first.Document.RelativePath, ExpectedRevisionID: first.Revision.RevisionID}}
	if err := f.service.Organize(ctx, f.token, "", entries); !errors.Is(err, ErrPathConflict) {
		t.Fatalf("file displaced implicit folder: %v", err)
	}
	if root, _ := f.service.Head(); root != child.Root {
		t.Fatal("rejected move advanced root")
	}
	if _, err := f.service.Delete(ctx, f.token, testDocumentTwo, &child.Revision.RevisionID); err != nil {
		t.Fatal(err)
	}
	if err := f.service.Organize(ctx, f.token, "", entries); err != nil {
		t.Fatal(err)
	}
	moved, err := f.service.Inspect(testDocumentOne)
	if err != nil || moved.RelativePath != "report" || moved.EffectiveRevisionID != first.Revision.RevisionID {
		t.Fatalf("move after tombstone: %#v, %v", moved, err)
	}
}

func TestImportRecoveryAfterParentReplacedByFile(t *testing.T) {
	f := newTopologyFixture(t)
	first := f.importFile(t, testDocumentOne, "source.txt")
	op := materializerOperation{Path: "in/copy.txt", Desired: true, ExclusiveCreate: true, ObjectID: string(first.Revision.ObjectID), Size: first.Revision.Size, ContentHash: first.Revision.ContentHash}
	m := f.materializer
	if err := m.prepare(t.Context(), writecoordinator.WriteIntent{Token: f.token, MutationRevision: 28}, []materializerOperation{op}); err != nil {
		t.Fatal(err)
	}
	parent := filepath.Join(m.filesRoot, "in")
	if err := os.Rename(parent, parent+".saved"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(parent, []byte("user-owned file"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := m.Recover(CurrentHead{}, false); !errors.Is(err, ErrImportRecoveryRequired) {
		t.Fatal(err)
	}
	assertMaterializedContent(t, m.filesRoot, "in", "user-owned file")
	assertMaterializedContent(t, m.filesRoot, "in.saved/copy.txt", "first")
	if err := os.Rename(parent, parent+".file"); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(parent+".saved", parent); err != nil {
		t.Fatal(err)
	}
	if err := m.Recover(CurrentHead{}, false); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(m.filesRoot, op.Path)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("uncommitted import survived", err)
	}
}
