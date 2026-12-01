package restore

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

type unavailableRuntime struct {
	fakeRuntime
	cannotStart bool
}

func (r *unavailableRuntime) Start(ctx context.Context) error {
	if r.cannotStart {
		return errors.New("runtime offline")
	}
	return r.fakeRuntime.Start(ctx)
}

func TestRestoreKeepsPreviousWorkspaceRecoverableAcrossRuntimeOutage(t *testing.T) {
	path := filepath.Join(t.TempDir(), "restore.json")
	rt := &unavailableRuntime{cannotStart: true}
	installer, after := &fakeInstaller{}, &fakeAfter{}
	first := New(path, rt, installer, after)
	if err := first.Restore(t.Context(), "local", "snapshot", "current"); err == nil {
		t.Fatal("unavailable runtime marked healthy")
	}
	journal, err := first.readJournal()
	if err != nil || journal.Stage != StageRollbackDataRestored || rt.running || after.captures != 0 || installer.rollbacks != 1 {
		t.Fatalf("unavailable runtime state %#v, err %v", journal, err)
	}
	rt.cannotStart = false
	reopened := New(path, rt, installer, after)
	if err := reopened.Recover(t.Context(), "local"); err != nil {
		t.Fatal(err)
	}
	if !rt.running || after.captures != 0 || installer.leaves != 1 || installer.audit != 1 {
		t.Fatalf("recovery installed a second snapshot: %#v %#v", rt, installer)
	}
}

func TestRestoreReopenChecksJournalBeforeCallingRuntime(t *testing.T) {
	valid := Journal{FormatVersion: 2, WorkspaceID: "local", SnapshotID: "snap", PreviousRoot: "old", StagingRoot: "staged", Stage: StageVerified}
	for _, tc := range []struct {
		name         string
		stage        Stage
		tail         string
		wantCaptures int
		valid        bool
	}{
		{"verified before snapshot", StageVerified, "", 1, true},
		{"committed before journal removal", StageCommitted, "", 0, true},
		{"two journal records", StageVerified, "{}", 0, false},
		{"interrupted JSON replacement", StageCommitted, "{", 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "journal.json")
			j := valid
			j.Stage = tc.stage
			raw, err := json.Marshal(j)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, append(raw, tc.tail...), 0600); err != nil {
				t.Fatal(err)
			}
			rt, installer, after := &fakeRuntime{}, &fakeInstaller{}, &fakeAfter{}
			err = New(path, rt, installer, after).Recover(t.Context(), "local")
			if tc.valid && err != nil || !tc.valid && !errors.Is(err, ErrJournalCorrupt) {
				t.Fatalf("recovery: %v", err)
			}
			if after.captures != tc.wantCaptures || rt.starts+rt.stops+installer.rollbacks+installer.leaves != 0 {
				t.Fatalf("unexpected recovery actions: %#v %#v %#v", rt, installer, after)
			}
			_, err = os.Stat(path)
			if tc.valid && !errors.Is(err, os.ErrNotExist) || !tc.valid && err != nil {
				t.Fatalf("journal retention: %v", err)
			}
		})
	}
}
