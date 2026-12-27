package filehistory

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

func TestMaterializerRetainsIncompleteRecoveryUntilBackupIsRestored(t *testing.T) {
	f := newHistoryFixture(t)
	saved, err := f.save(t.Context(), SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "reports/notes.txt", Kind: RevisionFormal, Content: []byte("canonical")})
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	files, journals := filepath.Join(dir, "files"), filepath.Join(dir, "journal")
	m, err := OpenMaterializer(files, journals, f.repository)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(files, "reports"), 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(files, "reports", "notes.txt")
	if err := os.WriteFile(path, []byte("external draft"), 0600); err != nil {
		t.Fatal(err)
	}
	intent := writecoordinator.WriteIntent{Token: f.token, MutationRevision: 2}
	if err := m.PrepareAndApply(t.Context(), intent, nil, map[string]Document{testDocumentOne: saved.Document}); err != nil {
		t.Fatal(err)
	}
	journalFile := filepath.Join(journals, "journal.json")
	original, err := os.ReadFile(journalFile)
	if err != nil {
		t.Fatal(err)
	}
	for _, damage := range []string{"truncated", "unknown state", "missing root binding", "missing backup reference", "missing staged content reference"} {
		t.Run(damage, func(t *testing.T) {
			var j materializerJournal
			if err := json.Unmarshal(original, &j); err != nil {
				t.Fatal(err)
			}
			switch damage {
			case "unknown state":
				j.State = "incomplete"
			case "missing root binding":
				j.FilesRootID = ""
			case "missing backup reference":
				j.Operations[0].Backup = ""
			case "missing staged content reference":
				j.Operations[0].Stage = ""
			}
			data, err := json.Marshal(j)
			if err != nil {
				t.Fatal(err)
			}
			if damage == "truncated" {
				data = data[:len(data)/2]
			}
			if err := os.WriteFile(journalFile, data, 0600); err != nil {
				t.Fatal(err)
			}
			if err := m.Recover(CurrentHead{}, false); !errors.Is(err, ErrMaterializerCorrupt) {
				t.Fatalf("recovery: %v", err)
			}
			assertMaterializedContent(t, files, "reports/notes.txt", "canonical")
		})
	}
	if err := os.WriteFile(journalFile, original, 0600); err != nil {
		t.Fatal(err)
	}
	var j materializerJournal
	if err := json.Unmarshal(original, &j); err != nil {
		t.Fatal(err)
	}
	backup := filepath.Join(journals, j.Transaction, j.Operations[0].Backup)
	if err := os.Rename(backup, backup+".offline"); err != nil {
		t.Fatal(err)
	}
	if err := m.Rollback(intent.MutationRevision); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rollback without backup: %v", err)
	}
	assertMaterializedContent(t, files, "reports/notes.txt", "canonical")
	if err := os.Rename(backup+".offline", backup); err != nil {
		t.Fatal(err)
	}
	if err := m.Recover(CurrentHead{}, false); err != nil {
		t.Fatal(err)
	}
	assertMaterializedContent(t, files, "reports/notes.txt", "external draft")
	if _, err := os.Stat(journalFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("recovery journal still present: %v", err)
	}
}

func TestMaterializationRejectsUnreadableSourceAndCanRetryAfterRepair(t *testing.T) {
	f := newHistoryFixture(t)
	saved, err := f.save(t.Context(), SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "readme.txt", Kind: RevisionFormal, Content: []byte("stored")})
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	files, journals := filepath.Join(dir, "files"), filepath.Join(dir, "journal")
	unavailable := &restoreReadFailureRepository{Repository: f.repository, target: saved.Revision.ObjectID, failure: os.ErrNotExist}
	m, err := OpenMaterializer(files, journals, unavailable)
	if err != nil {
		t.Fatal(err)
	}
	intent := writecoordinator.WriteIntent{Token: f.token, MutationRevision: 2}
	next := map[string]Document{testDocumentOne: saved.Document}
	run := func() error { return m.PrepareAndApply(t.Context(), intent, nil, next) }
	if err := run(); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing source: %v", err)
	}
	unavailable.failure = nil
	unavailable.content = "broken"
	if err := run(); err == nil {
		t.Fatal("mismatched immutable content accepted")
	}
	entries, err := os.ReadDir(journals)
	if err != nil || len(entries) != 0 {
		t.Fatalf("partially staged transaction retained %#v: %v", entries, err)
	}
	if _, err := os.Stat(filepath.Join(files, "readme.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("visible document before repair: %v", err)
	}
	unavailable.content = ""
	if err := run(); err != nil {
		t.Fatal(err)
	}
	if err := m.Finalize(intent.MutationRevision); err != nil {
		t.Fatal(err)
	}
	assertMaterializedContent(t, files, "readme.txt", "stored")
}
