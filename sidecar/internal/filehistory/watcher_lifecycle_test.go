package filehistory

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

func TestWatcherObservesNewDirectoriesAndResumesAfterClose(t *testing.T) {
	f := newHistoryFixture(t)
	ingestor, err := NewIngestor(f.service, nil)
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	events := make(chan WatchEvent, 64)
	w, err := NewWatcher(root, ingestor, func() writecoordinator.Token { return f.token }, func(e WatchEvent) { events <- e }, nil)
	if err != nil {
		t.Fatal(err)
	}
	w.maxSize = 8
	if err := w.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	if err := w.Start(t.Context()); err == nil {
		t.Fatal("started two watchers for one directory")
	}
	nested := filepath.Join(root, "imports")
	if err := os.Mkdir(nested, 0700); err != nil {
		t.Fatal(err)
	}
	name := filepath.Join(nested, "data.txt")
	if err := os.WriteFile(name, []byte("one"), 0600); err != nil {
		t.Fatal(err)
	}
	// Start returns after the initial scan. Until the first subscription event
	// arrives, touch the same file, without changing its contents, so startup
	// scheduling cannot lose the notification we are waiting for.
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	deadline := time.NewTimer(10 * time.Second)
	defer deadline.Stop()
ready:
	for {
		select {
		case e := <-events:
			if e.Err != nil {
				t.Fatal(e.Err)
			}
			if e.Path == "imports/data.txt" && e.Mutated {
				break ready
			}
		case now := <-ticker.C:
			if err := os.Chtimes(name, now, now); err != nil {
				t.Fatal(err)
			}
		case <-deadline.C:
			t.Fatal("did not ingest file in new directory")
		}
	}
	id := f.service.List()[0].DocumentID
	if err := os.WriteFile(name, []byte("oversized content"), 0600); err != nil {
		t.Fatal(err)
	}
	waitFor := func(match func(WatchEvent) bool) {
		t.Helper()
		timer := time.NewTimer(10 * time.Second)
		defer timer.Stop()
		for {
			select {
			case ev := <-events:
				if match(ev) {
					return
				}
			case <-timer.C:
				t.Fatal("timed out waiting for file notification")
			}
		}
	}
	waitFor(func(ev WatchEvent) bool {
		return ev.Err != nil && ev.Err.Error() == "filehistory.watcher_file_too_large" && filepath.Clean(ev.Path) == name
	})
	doc, err := f.service.Inspect(id)
	if err != nil || len(doc.Revisions) != 1 {
		t.Fatalf("oversized edit was recorded %#v: %v", doc, err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(name, []byte("fixed"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := w.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	doc, err = f.service.Inspect(id)
	if err != nil || len(doc.Revisions) != 2 || doc.Revisions[1].Size != 5 {
		t.Fatalf("reopened watcher missed repaired edit %#v: %v", doc, err)
	}
}
