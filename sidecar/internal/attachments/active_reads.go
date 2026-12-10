package attachments

import (
	"context"
	"sync"

	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/filesystem"

	"github.com/vibetable/vibetable/sidecar/internal/mutation"
)

// A reader is registered in the same database transaction that validates its member.
// After a committed removal no further reader can register for that member.
type activeReads struct {
	mu   sync.Mutex
	keys map[string]map[*objectRead]struct{}
}

type objectRead struct{ stop func() }

func workspaceReads(app core.App) *activeReads {
	return app.Store().GetOrSet("vibetable.managedAttachmentReads", func() any {
		return &activeReads{keys: make(map[string]map[*objectRead]struct{})}
	}).(*activeReads)
}

// RetireRemovedReadersOnCommit registers before any record Save in this batch.
// PocketBase queues one callback per Save, but each callback observes the final
// file state of its record. Prepare validates every selected member before commit.
func (manager *Manager) RetireRemovedReadersOnCommit(app core.App, collection *core.Collection, operations []mutation.NormalizedOperation) {
	var removed []string
	for _, op := range operations {
		if op.Attachment == nil {
			continue
		}
		for _, name := range op.Attachment.RemoveStoredNames {
			removed = append(removed, collection.BaseFilesPath()+"/"+*op.RecordID+"/"+name)
		}
	}
	if len(removed) == 0 {
		return
	}
	reads := workspaceReads(app)
	app.TxInfo().OnComplete(func(commitErr error) error {
		if commitErr == nil {
			for _, key := range removed {
				reads.retire(key)
			}
		}
		return nil
	})
}

func (reads *activeReads) track(key string, stop func()) func() {
	reads.mu.Lock()
	defer reads.mu.Unlock()
	if reads.keys[key] == nil {
		reads.keys[key] = make(map[*objectRead]struct{})
	}
	read := &objectRead{stop: stop}
	reads.keys[key][read] = struct{}{}
	return func() {
		reads.mu.Lock()
		defer reads.mu.Unlock()
		delete(reads.keys[key], read)
		if len(reads.keys[key]) == 0 {
			delete(reads.keys, key)
		}
	}
}

func (reads *activeReads) retire(key string) {
	reads.mu.Lock()
	stops := reads.keys[key]
	delete(reads.keys, key)
	reads.mu.Unlock()
	for read := range stops {
		read.stop()
	}
}

func (reads *activeReads) createThumb(ctx context.Context, app core.App, fsys *filesystem.System, ref Reference, original, target, variant string) error {
	fillCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	done := make(chan struct{})
	var release func()
	// The first lookup may precede waiting on a concurrent fill. Validate and register
	// this physical source together before PocketBase opens its internal decoder.
	err := app.RunInTransaction(func(tx core.App) error {
		if _, _, err := resolveReference(tx, ref, variant); err != nil {
			return err
		}
		release = reads.track(original, func() { cancel(); <-done })
		return nil
	})
	if release != nil {
		defer release()
	}
	defer close(done)
	if err != nil {
		return err
	}
	fsys.SetContext(fillCtx)
	defer fsys.SetContext(ctx)
	// No transaction is held. CreateThumb closes its original reader on return.
	// The wait above ends before the subsequent transaction that opens the cache.
	return fsys.CreateThumb(original, target, variant)
}
