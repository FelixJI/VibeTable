package restore

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

var errInstallInterrupted = errors.New("install interrupted")
var errRollbackInterrupted = errors.New("rollback interrupted")
var errCaptureUnavailable = errors.New("snapshot repository unavailable")

type interruptedInstaller struct {
	fakeInstaller
	fail                string
	rollbackInterrupted bool
}

func (s *interruptedInstaller) Stage(context.Context, string, string) (string, error) {
	if s.fail == "stage" {
		return "", errInstallInterrupted
	}
	return "staged", nil
}
func (s *interruptedInstaller) InstallData(context.Context, string, string) error {
	if s.fail == "data" {
		return errInstallInterrupted
	}
	return nil
}
func (s *interruptedInstaller) InstallFilesAsRestoreLeaves(ctx context.Context, staged, root string) error {
	if s.fail == "leaves" {
		return errInstallInterrupted
	}
	return s.fakeInstaller.InstallFilesAsRestoreLeaves(ctx, staged, root)
}
func (s *interruptedInstaller) CommitAuditEpoch(ctx context.Context, workspace, snapshot string) error {
	if s.fail == "audit" {
		return errInstallInterrupted
	}
	return s.fakeInstaller.CommitAuditEpoch(ctx, workspace, snapshot)
}
func (s *interruptedInstaller) Rollback(ctx context.Context, staged, root string) error {
	if s.rollbackInterrupted {
		return errRollbackInterrupted
	}
	return s.fakeInstaller.Rollback(ctx, staged, root)
}

func TestRestoreInstallerFailuresSettleAtTheRightBoundary(t *testing.T) {
	for _, stage := range []string{"stage", "data", "leaves", "audit"} {
		t.Run(stage, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "restore.json")
			runtime := &fakeRuntime{running: true}
			installer := &interruptedInstaller{fakeInstaller: fakeInstaller{runtime: runtime}, fail: stage}
			after := &fakeAfter{}
			coordinator := New(path, runtime, installer, after)
			if err := coordinator.Restore(t.Context(), "local", "snap", "current"); !errors.Is(err, errInstallInterrupted) {
				t.Fatalf("restore error %v", err)
			}
			if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("journal remains: %v", err)
			}
			if stage == "stage" {
				if runtime.stops != 0 || installer.rollbacks != 0 {
					t.Fatal("runtime was interrupted before staging completed")
				}
			} else if installer.rollbacks != 1 || !runtime.running || len(runtime.healthGenerations) != 1 {
				t.Fatalf("rollback did not restore runtime: installer=%#v runtime=%#v", installer, runtime)
			}
			if after.captures != 0 {
				t.Fatal("failed restore captured a recovery snapshot")
			}
		})
	}
}

func TestInterruptedRollbackResumesOnlyForItsWorkspace(t *testing.T) {
	path := filepath.Join(t.TempDir(), "restore.json")
	runtime := &fakeRuntime{running: true}
	installer := &interruptedInstaller{fakeInstaller: fakeInstaller{runtime: runtime}, fail: "leaves", rollbackInterrupted: true}
	after := &fakeAfter{}
	c := New(path, runtime, installer, after)
	err := c.Restore(t.Context(), "local", "snapshot", "current")
	if !errors.Is(err, errInstallInterrupted) || !errors.Is(err, errRollbackInterrupted) {
		t.Fatalf("lost failure cause: %v", err)
	}
	j, err := c.readJournal()
	if err != nil || j.Stage != StageRollbackServicesStopped || runtime.running {
		t.Fatalf("pending rollback=%#v running=%v err=%v", j, runtime.running, err)
	}

	reopened := New(path, runtime, installer, after)
	installer.rollbackInterrupted = false
	if err := reopened.Recover(t.Context(), "other"); !errors.Is(err, ErrWorkspaceMismatch) {
		t.Fatalf("foreign workspace: %v", err)
	}
	if installer.rollbacks != 0 || runtime.running {
		t.Fatal("foreign workspace resumed a pending rollback")
	}
	if err := reopened.Recover(t.Context(), "local"); err != nil {
		t.Fatal(err)
	}
	if err := reopened.Recover(t.Context(), "local"); err != nil {
		t.Fatal(err)
	}
	if installer.rollbacks != 1 || !runtime.running || after.captures != 0 {
		t.Fatalf("rollback count=%d runtime=%v captures=%d", installer.rollbacks, runtime.running, after.captures)
	}
}

type unavailableCapture struct{ attempts int }

func (c *unavailableCapture) CaptureRecovery(context.Context, string) error {
	c.attempts++
	return errCaptureUnavailable
}

func TestVerifiedRestoreRetriesRecoverySnapshotWithoutReinstalling(t *testing.T) {
	path := filepath.Join(t.TempDir(), "restore.json")
	runtime, installer := &fakeRuntime{}, &fakeInstaller{}
	failed := &unavailableCapture{}
	c := New(path, runtime, installer, failed)
	if err := c.Restore(t.Context(), "local", "snapshot", "root"); !errors.Is(err, errCaptureUnavailable) {
		t.Fatal(err)
	}
	if err := c.Recover(t.Context(), "local"); !errors.Is(err, errCaptureUnavailable) {
		t.Fatal(err)
	}
	journal, err := c.readJournal()
	if err != nil || journal.Stage != StageRecoverySnapshotPending || failed.attempts != 2 {
		t.Fatalf("pending=%#v, attempts=%d, err=%v", journal, failed.attempts, err)
	}
	healthy := &fakeAfter{}
	reopened := New(path, runtime, installer, healthy)
	if err := reopened.Recover(t.Context(), "local"); err != nil {
		t.Fatal(err)
	}
	if err := reopened.Recover(t.Context(), "local"); err != nil {
		t.Fatal(err)
	}
	if healthy.captures != 1 || installer.leaves != 1 || installer.audit != 1 || installer.rollbacks != 0 || runtime.starts != 1 {
		t.Fatalf("duplicated effects: %#v %#v %#v", runtime, installer, healthy)
	}
}
