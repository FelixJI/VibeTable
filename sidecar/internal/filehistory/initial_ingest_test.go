package filehistory

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/objectrepo"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

func newIntakeWatcher(t *testing.T, f historyFixture, count int, events *[]WatchEvent) *Watcher {
	t.Helper()
	root := t.TempDir()
	for index := range count {
		name := fmt.Sprintf("file-%02d.txt", index)
		if err := os.WriteFile(filepath.Join(root, name), []byte(name), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	ingestor, err := NewIngestor(f.service, nil)
	if err != nil {
		t.Fatal(err)
	}
	w, err := NewWatcher(root, ingestor, func() writecoordinator.Token { return f.token },
		func(e WatchEvent) { *events = append(*events, e) }, nil)
	if err != nil {
		t.Fatal(err)
	}
	return w
}

func TestInitialScanIsolatesPerFileLimitsAndFolderConflicts(t *testing.T) {
	for _, name := range []string{"quota", "folder"} {
		t.Run(name, func(t *testing.T) {
			f := newHistoryFixture(t)
			rejected, accepted := 0, 1
			wantErr := ErrPathConflict
			if name == "quota" {
				// One revision remains available across these three real chains.
				layout := buildCapacityRoot(t, f, capacitySpec{name: "last-slot", multiDocs: 3, multiChain: 3333})
				f.service = openCapacityService(t, f, layout)
				rejected, accepted = 1, 0
				wantErr = ErrResourceLimit
			} else if err := f.service.Organize(t.Context(), f.token, "file-00.txt/empty", nil); err != nil {
				t.Fatal(err)
			}
			before := len(f.service.List())
			var events []WatchEvent
			w := newIntakeWatcher(t, f, 2, &events)
			if err := w.Start(t.Context()); err != nil {
				t.Fatalf("one rejected file prevented opening the workspace: %v", err)
			}
			if err := w.Close(); err != nil {
				t.Fatal(err)
			}
			if len(events) < 2 || !errors.Is(events[rejected].Err, wantErr) || events[rejected].Mutated ||
				!events[accepted].Mutated || len(f.service.List()) != before+1 {
				t.Fatalf("expected one accepted path and one rejection: %+v", events)
			}
			for _, event := range events[:2] {
				assertMaterializedContent(t, w.filesRoot, event.Path, event.Path)
			}
		})
	}
}

func TestInitialScanFailsBeforePublishingAnIncompleteGroup(t *testing.T) {
	for _, fault := range []string{"missing receipt", "cancel at last revision", "cancel after object commit"} {
		t.Run(fault, func(t *testing.T) {
			f := newHistoryFixture(t)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var events []WatchEvent
			w := newIntakeWatcher(t, f, 2, &events)
			defer w.Close()
			switch fault {
			case "cancel after object commit":
				f.service.repository = &incompleteCommitRepository{
					Repository: f.repository,
					fault:      func(*objectrepo.DurableCommitReceipt) { cancel() },
				}
			case "missing receipt":
				f.service.repository = &incompleteCommitRepository{
					Repository: f.repository,
					fault: func(r *objectrepo.DurableCommitReceipt) {
						for name := range r.Objects {
							delete(r.Objects, name)
							break
						}
					},
				}
			case "cancel at last revision":
				allocate := f.service.newID
				count := 0
				f.service.newID = func() (string, error) {
					count++
					if count == 2 {
						cancel()
					}
					return allocate()
				}
			}
			err := w.Start(ctx)
			if fault == "missing receipt" {
				if err == nil || err.Error() != "filehistory.content_receipt_invalid" {
					t.Fatalf("receipt failure = %v", err)
				}
			} else if !errors.Is(err, context.Canceled) {
				t.Fatalf("scan cancellation = %v", err)
			}
			_, c := f.coordinator.Current()
			if c.MutationRevision != 0 || len(f.service.List()) != 0 || len(events) != 0 {
				t.Fatalf("failed group was published: counters=%+v events=%+v", c, events)
			}
		})
	}
}

func TestInitialScanIsolatesFileReplacedByDirectoryBeforePublication(t *testing.T) {
	f, root, _ := raceSetup(t)
	raceWriteDisk(t, root, "same")
	for name, text := range map[string]string{"b.txt": "same", "c.txt": "other"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// The oversize input is enumerated last, after the three stable reads.
	// A replaced path must neither block its peers nor cause a false copy.
	displaced := filepath.Join(t.TempDir(), "original.txt")
	seam := &raceSeam{inject: func() {
		target := filepath.Join(root, "a.txt")
		if err := os.Rename(target, displaced); err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(target, 0o700); err != nil {
			t.Fatal(err)
		}
	}}
	w := raceWatcher(t, f, root, seam)
	if err := w.Start(t.Context()); err != nil {
		t.Fatalf("one replaced path blocked workspace startup: %v", err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	var reports []string
	for _, event := range seam.events {
		switch event.Path {
		case "a.txt":
			if !errors.Is(event.Err, ErrUnsafeFilePath) || event.Mutated || event.Confirmation != nil {
				t.Fatalf("unsafe path was not rejected: %+v", event)
			}
		case "b.txt", "c.txt":
			if event.Err != nil || !event.Mutated || event.Confirmation != nil {
				t.Fatalf("healthy sibling did not commit independently: %+v", event)
			}
		default:
			continue
		}
		reports = append(reports, event.Path)
	}
	_, counters := f.coordinator.Current()
	if !seam.fired || !slices.Equal(reports, []string{"a.txt", "b.txt", "c.txt"}) || len(f.service.List()) != 2 || counters.MutationRevision != 1 {
		t.Fatalf("unexpected scan results: events=%+v counters=%+v", seam.events, counters)
	}
	if info, err := os.Stat(filepath.Join(root, "a.txt")); err != nil || !info.IsDir() {
		t.Fatalf("replacement was changed: %v %v", info, err)
	}
	assertMaterializedContent(t, filepath.Dir(displaced), "original.txt", "same")
	assertMaterializedContent(t, root, "b.txt", "same")
	assertMaterializedContent(t, root, "c.txt", "other")
}

type unavailableObservationRepository struct{ objectrepo.Repository }

func (unavailableObservationRepository) Open(context.Context, objectrepo.ObjectID) (io.ReadCloser, error) {
	return nil, ErrUnsafeFilePath
}

func TestInitialScanKeepsRepositoryPathFailureFatal(t *testing.T) {
	f, root, _ := raceSetup(t)
	raceWriteDisk(t, root, "original")
	// The same error code from repository verification is not evidence
	// that the working path was replaced. Do not skip this failure.
	f.service.materializer.repository = unavailableObservationRepository{f.repository}
	seam := &raceSeam{}
	w := raceWatcher(t, f, root, seam)
	defer w.Close()
	if err := w.Start(t.Context()); !errors.Is(err, ErrUnsafeFilePath) {
		t.Fatalf("repository failure did not stop the group: %v", err)
	}
	_, counters := f.coordinator.Current()
	if counters.MutationRevision != 0 || len(f.service.List()) != 0 || raceReadDisk(t, root) != "original" {
		t.Fatalf("repository failure allowed publication: %+v", counters)
	}
	for _, event := range seam.events {
		if event.Path == "a.txt" || event.Mutated {
			t.Fatalf("unexpected file notification: %+v", event)
		}
	}
}

func TestInitialScanUsesCurrentIdentityIfAFileWasImportedDuringEnumeration(t *testing.T) {
	f, root, _ := raceSetup(t)
	raceWriteDisk(t, root, "original")
	if err := os.WriteFile(filepath.Join(root, "b.txt"), []byte("another"), 0o600); err != nil {
		t.Fatal(err)
	}
	var imported Revision
	seam := &raceSeam{inject: func() {
		imported = raceSaveFormal(t, f, testDocumentOne, "new")
	}}
	w := raceWatcher(t, f, root, seam)
	if err := w.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if !seam.fired || len(f.service.List()) != 2 || raceEffective(t, f).RevisionID != imported.RevisionID ||
		raceReadDisk(t, root) != "new" {
		t.Fatal("a stale initial observation replaced the concurrent import")
	}
	var confirmed, saved bool
	for _, e := range seam.events {
		if e.Path == "a.txt" && e.Confirmation != nil && !e.Mutated {
			candidates := e.Confirmation.CandidateDocumentIDs
			confirmed = len(candidates) == 1 && candidates[0] == testDocumentOne
		}
		if e.Path == "b.txt" && e.Mutated {
			saved = true
		}
	}
	if !confirmed || !saved {
		t.Fatalf("expected confirmation for a.txt and publication of b.txt, got %+v", seam.events)
	}
}

func TestInitialScanPreservesProvisionalSequenceAcrossProgressIntervals(t *testing.T) {
	f := newHistoryFixture(t)
	if err := f.service.ConfigureClaimMode(f.token.ClaimID, true); err != nil {
		t.Fatal(err)
	}
	var events []WatchEvent
	const count = initialScanInterval + 2
	w := newIntakeWatcher(t, f, count, &events)
	if err := w.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	_, heads := f.service.Head()
	documents := f.service.List()
	if len(events) != count || len(documents) != count || heads != 2 {
		t.Fatalf("documents=%d events=%d heads=%d", len(documents), len(events), heads)
	}
	for _, d := range documents {
		r := d.Revisions[0]
		if r.RevisionOrdinal != 0 || r.LocalSequence == nil || *r.LocalSequence < 1 ||
			*r.LocalSequence > count || events[*r.LocalSequence-1].Path != d.RelativePath {
			t.Fatalf("wrong provisional order for %s: %+v", d.RelativePath, r)
		}
	}
}
