package filehistory

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestImportRollbackPreservesDiskOccupants(t *testing.T) {
	for _, scenario := range []string{"late-target", "edited-publication", "replaced-with-identical-bytes", "unmodified-publication"} {
		t.Run(scenario, func(t *testing.T) {
			f := newHistoryFixture(t)
			root := t.TempDir()
			m, err := OpenMaterializer(filepath.Join(root, "files"), filepath.Join(root, "journal"), f.repository)
			if err != nil {
				t.Fatal(err)
			}
			saved, err := f.save(t.Context(), SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "copy.txt", Kind: RevisionFormal, Content: []byte("ours")})
			if err != nil {
				t.Fatal(err)
			}
			transaction := filepath.Join(m.journalRoot, "txn-import")
			if err := os.Mkdir(transaction, 0700); err != nil {
				t.Fatal(err)
			}
			journal := materializerJournal{Operations: []materializerOperation{{Path: "copy.txt", Desired: true, ExclusiveCreate: true, ObjectID: string(saved.Revision.ObjectID), Size: saved.Revision.Size, ContentHash: saved.Revision.ContentHash}}}
			if err := m.stage(t.Context(), transaction, &journal); err != nil {
				t.Fatal(err)
			}
			target := filepath.Join(m.filesRoot, "copy.txt")
			if scenario == "late-target" {
				if err := os.WriteFile(target, []byte("theirs"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			err = m.apply(transaction, journal)
			if scenario == "late-target" {
				if !errors.Is(err, ErrPathConflict) {
					t.Fatal(err)
				}
			} else if err != nil {
				t.Fatal(err)
			}
			switch scenario {
			case "edited-publication":
				if err := os.WriteFile(target, []byte("edited"), 0600); err != nil {
					t.Fatal(err)
				}
			case "replaced-with-identical-bytes":
				if err := os.Rename(target, target+".old"); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(target, []byte("ours"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if err := m.rollback(transaction, journal); err != nil {
				t.Fatal(err)
			}
			switch scenario {
			case "late-target":
				assertMaterializedContent(t, m.filesRoot, "copy.txt", "theirs")
			case "edited-publication":
				assertMaterializedContent(t, m.filesRoot, "copy.txt", "edited")
			case "replaced-with-identical-bytes":
				assertMaterializedContent(t, m.filesRoot, "copy.txt", "ours")
			case "unmodified-publication":
				if _, err := os.Stat(target); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("uncommitted file survived: %v", err)
				}
			}
		})
	}
}
