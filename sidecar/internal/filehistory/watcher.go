package filehistory

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
	"github.com/vibetable/vibetable/sidecar/internal/objectrepo"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

const (
	defaultWatcherMaxFileSize = int64(512 << 20)
	watcherDebounce           = 250 * time.Millisecond
	watcherStabilityDelay     = 75 * time.Millisecond
	watcherPeriodicRescan     = 30 * time.Second

	// Finish each startup progress interval before reporting it. Also bound
	// the bytes held by one repository writer when scanning larger files.
	initialScanInterval   = 25
	initialScanBatchBytes = 16 << 20
)

type WatchEvent struct {
	Path                string
	PreviousChangeID    string
	Confirmation        *IdentityConfirmation
	ObservedContentHash string
	ObservedSize        int64
	Missing             bool
	Err                 error
	Mutated             bool
}

type Watcher struct {
	filesRoot string
	ingestor  *Ingestor
	token     func() writecoordinator.Token
	maxSize   int64
	onEvent   func(WatchEvent)
	pending   func(context.Context) (map[string]string, error)
	logger    *slog.Logger

	mu      sync.Mutex
	cancel  context.CancelFunc
	done    chan struct{}
	started bool
}

func NewWatcher(
	filesRoot string,
	ingestor *Ingestor,
	token func() writecoordinator.Token,
	onEvent func(WatchEvent),
	logger *slog.Logger,
) (*Watcher, error) {
	if ingestor == nil || token == nil {
		return nil, errors.New("filehistory.watcher_dependencies_required")
	}
	root, err := cleanAbsoluteRoot(filesRoot)
	if err != nil {
		return nil, err
	}
	if err := ensureSafeDirectory(root); err != nil {
		return nil, err
	}
	return &Watcher{
		filesRoot: root,
		ingestor:  ingestor,
		token:     token,
		maxSize:   defaultWatcherMaxFileSize,
		onEvent:   onEvent,
		logger:    logger,
	}, nil
}

// WithPendingChanges binds a read-only snapshot provider before the first
// scan. A delayed event may replace only the reminder seen by that scan.
func (watcher *Watcher) WithPendingChanges(load func(context.Context) (map[string]string, error)) *Watcher {
	watcher.pending = load
	return watcher
}

// Start performs the initial reconciliation synchronously, then supervises an
// fsnotify subscription. Every subscription recreation is followed by another
// full reconciliation so missed events cannot silently disappear.
func (watcher *Watcher) Start(ctx context.Context) error {
	if watcher == nil {
		return errors.New("filehistory.watcher_required")
	}
	watcher.mu.Lock()
	if watcher.started {
		watcher.mu.Unlock()
		return errors.New("filehistory.watcher_already_started")
	}
	runContext, cancel := context.WithCancel(context.Background())
	watcher.cancel = cancel
	watcher.done = make(chan struct{})
	watcher.started = true
	watcher.mu.Unlock()
	if err := watcher.rescan(ctx, true); err != nil {
		cancel()
		close(watcher.done)
		return err
	}
	go watcher.run(runContext)
	return nil
}

func (watcher *Watcher) Close() error {
	if watcher == nil {
		return nil
	}
	watcher.mu.Lock()
	if !watcher.started {
		watcher.mu.Unlock()
		return nil
	}
	cancel := watcher.cancel
	done := watcher.done
	watcher.started = false
	watcher.mu.Unlock()
	cancel()
	<-done
	return nil
}

func (watcher *Watcher) run(ctx context.Context) {
	defer close(watcher.done)
	for ctx.Err() == nil {
		err := watcher.runSubscription(ctx)
		if ctx.Err() != nil {
			return
		}
		watcher.emit(WatchEvent{Err: err})
		timer := time.NewTimer(watcherDebounce)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		if err := watcher.Rescan(ctx); err != nil && ctx.Err() == nil {
			watcher.emit(WatchEvent{Err: err})
		}
	}
}

func (watcher *Watcher) runSubscription(ctx context.Context) error {
	subscription, err := fsnotify.NewWatcher()
	if err != nil {
		return err
	}
	defer subscription.Close()
	if err := watcher.addDirectories(subscription); err != nil {
		return err
	}
	debounce := time.NewTimer(time.Hour)
	if !debounce.Stop() {
		<-debounce.C
	}
	defer debounce.Stop()
	periodic := time.NewTicker(watcherPeriodicRescan)
	defer periodic.Stop()
	pending := false
	for {
		select {
		case <-ctx.Done():
			return nil
		case event, ok := <-subscription.Events:
			if !ok {
				return errors.New("filehistory.watcher_events_closed")
			}
			if event.Op&fsnotify.Create != 0 {
				if info, statErr := os.Lstat(event.Name); statErr == nil &&
					info.IsDir() && !pathHasReparsePoint(event.Name) {
					_ = watcher.addDirectoryTree(subscription, event.Name)
				}
			}
			pending = true
			debounce.Reset(watcherDebounce)
		case err, ok := <-subscription.Errors:
			if !ok {
				return errors.New("filehistory.watcher_errors_closed")
			}
			return err
		case <-debounce.C:
			if pending {
				pending = false
				if err := watcher.Rescan(ctx); err != nil {
					watcher.emit(WatchEvent{Err: err})
				}
			}
		case <-periodic.C:
			if err := watcher.Rescan(ctx); err != nil {
				watcher.emit(WatchEvent{Err: err})
			}
		}
	}
}

func (watcher *Watcher) addDirectories(
	subscription *fsnotify.Watcher,
) error {
	return watcher.addDirectoryTree(subscription, watcher.filesRoot)
}

func (watcher *Watcher) addDirectoryTree(
	subscription *fsnotify.Watcher,
	root string,
) error {
	return filepath.WalkDir(root, func(
		path string,
		entry os.DirEntry,
		err error,
	) error {
		if err != nil {
			return err
		}
		if !entry.IsDir() {
			return nil
		}
		if pathHasReparsePoint(path) {
			if path == root {
				return ErrUnsafeFilePath
			}
			return filepath.SkipDir
		}
		return subscription.Add(path)
	})
}

func (watcher *Watcher) Rescan(ctx context.Context) error {
	return watcher.rescan(ctx, false)
}

func (watcher *Watcher) rescan(ctx context.Context, initial bool) error {
	var logger *slog.Logger
	if initial {
		logger = watcher.logger
	}
	if logger != nil {
		logger.Info("filehistory.initial_scan.started")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	var pending map[string]string
	if watcher.pending != nil {
		var err error
		pending, err = watcher.pending(ctx)
		if err != nil {
			return err
		}
	}
	// Capture the CAS basis before reading bytes so a newer revision cannot
	// authorize a stale snapshot.
	documents := watcher.ingestor.service.List()
	activeByPath := make(map[string]Document, len(documents))
	for _, document := range documents {
		if document.Status == DocumentActive {
			key, keyErr := windowsPathKey(document.RelativePath)
			if keyErr != nil {
				return keyErr
			}
			if _, exists := activeByPath[key]; exists {
				return ErrPathConflict
			}
			activeByPath[key] = document
		}
	}
	onDisk, err := watcher.scanStableFiles(ctx, activeByPath)
	if err != nil {
		return err
	}
	paths := make([]string, 0, len(onDisk))
	for relative := range onDisk {
		paths = append(paths, relative)
	}
	sort.Strings(paths)
	if logger != nil {
		logger.Info(fmt.Sprintf("filehistory.initial_scan.enumerated.%d", len(paths)))
	}
	token := watcher.token()
	_, conservative := watcher.ingestor.resolver.(ConservativeIdentityResolver)
	var batch []ExternalChange
	batchBytes := 0
	flush := func() error {
		err := watcher.ingestScanGroup(ctx, batch, pending)
		batch = batch[:0]
		batchBytes = 0
		return err
	}
	for index, relative := range paths {
		if index > 0 && index%initialScanInterval == 0 {
			if err := flush(); err != nil {
				return err
			}
			if logger != nil {
				logger.Info(fmt.Sprintf("filehistory.initial_scan.progress.%d_of_%d", index, len(paths)))
			}
		}
		content := onDisk[relative]
		key, keyErr := windowsPathKey(relative)
		if keyErr != nil {
			return keyErr
		}
		document, tracked := activeByPath[key]
		if tracked {
			delete(activeByPath, key)
			if matchesEffectiveContent(document, content) {
				continue
			}
		}
		change := ExternalChange{
			Token: token, Kind: ExternalStableSave,
			TargetPath: relative,
			Content:    content, ContentProvided: true,
			RevisionKind: RevisionAutosave,
			MimeType:     SourceMediaType(relative),
			CreatedBy:    "workspace-file-watcher",
			DeviceID:     token.ClaimID,
			Comment:      "Ingested from files/",
		}
		if tracked {
			change.DocumentID = document.DocumentID
			change.ExpectedEffectiveRevision =
				stringPointer(document.EffectiveRevisionID)
		} else {
			// An untracked path carries a pre-allocated identity so the
			// resolver can distinguish a genuine new document from a path that
			// gained a tracked identity while the scan was running.
			change.DocumentID = watcher.ingestor.newID()
		}
		// An oversized original gets its own publication.
		collect := initial && conservative && !tracked
		if !collect || batchBytes+len(content) > initialScanBatchBytes {
			if err := flush(); err != nil {
				return err
			}
		}
		if collect {
			batch = append(batch, change)
			batchBytes += len(content)
		} else {
			watcher.ingestOne(ctx, change, pending[relative])
		}
	}
	if err := flush(); err != nil {
		return err
	}
	missing := make([]Document, 0, len(activeByPath))
	for _, document := range activeByPath {
		missing = append(missing, document)
	}
	sort.Slice(missing, func(left, right int) bool {
		return missing[left].RelativePath < missing[right].RelativePath
	})
	for _, document := range missing {
		event, err := watcher.missingEvent(ctx, document)
		if err != nil {
			return err
		}
		// A callback can publish a repair. Recheck each candidate just
		// before delivery and never invoke callbacks under the history lock.
		if event != nil {
			event.PreviousChangeID = pending[event.Path]
			watcher.emit(*event)
		}
	}
	if logger != nil {
		logger.Info(fmt.Sprintf("filehistory.initial_scan.completed.%d", len(paths)))
	}
	return nil
}

// A name absent from WalkDir never passed through stableRead. It may have
// been held temporarily by the materializer, or skipped after a read error.
func (watcher *Watcher) missingEvent(ctx context.Context, expected Document) (*WatchEvent, error) {
	service := watcher.ingestor.service
	service.mu.RLock()
	defer service.mu.RUnlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	current, ok := service.documents[expected.DocumentID]
	if !ok || current.Status != DocumentActive || current.RelativePath != expected.RelativePath {
		return nil, nil
	}
	// Losing files/ itself is a scan failure, not a removal of each leaf.
	root, err := os.Lstat(watcher.filesRoot)
	if err != nil || !root.IsDir() || pathHasReparsePoint(watcher.filesRoot) {
		return nil, errors.Join(ErrUnsafeFilePath, err)
	}
	target := filepath.Join(watcher.filesRoot, filepath.FromSlash(expected.RelativePath))
	info, err := safeLstat(target, watcher.filesRoot)
	if !errors.Is(err, os.ErrNotExist) {
		if err != nil || !info.Mode().IsRegular() {
			return &WatchEvent{Path: expected.RelativePath, Err: errors.Join(ErrUnsafeFilePath, err)}, nil
		}
		return nil, nil
	}
	return &WatchEvent{
		Path:    expected.RelativePath,
		Missing: true,
		Confirmation: &IdentityConfirmation{
			Reason: "tracked file is missing; delete, rename, or move " +
				"requires confirmation",
			CandidateDocumentIDs: []string{expected.DocumentID},
		},
	}, nil
}

func (watcher *Watcher) ReadStable(
	ctx context.Context,
	relative string,
) ([]byte, error) {
	return watcher.readRelative(ctx, relative, nil)
}

func (watcher *Watcher) readRelative(ctx context.Context, relative string, observed *FileObservation) ([]byte, error) {
	if watcher == nil {
		return nil, errors.New("filehistory.watcher_required")
	}
	normalized, err := normalizePath(relative)
	if err != nil || normalized != relative {
		return nil, ErrUnsafeFilePath
	}
	target := filepath.Join(
		watcher.filesRoot,
		filepath.FromSlash(normalized),
	)
	if _, err := safeLstat(target, watcher.filesRoot); err != nil {
		return nil, err
	}
	return watcher.stableRead(ctx, target, nil, observed)
}

// publishedFiles is private to one walk. Look only at the head seen while
// reading a previously untracked file, never a later head from reconciliation.
// Committed documents have unique paths (validatePaths). Use the exact spelling
// here so an alias cannot suppress a real external identity conflict.
type publishedFiles struct {
	root   objectrepo.ManifestID
	byPath map[string]Document
}

func (files *publishedFiles) refreshLocked(service *Service) {
	if files.root == service.root {
		return
	}
	files.root = service.root
	files.byPath = make(map[string]Document, len(service.documents))
	for _, document := range service.documents {
		if document.Status == DocumentActive {
			files.byPath[document.RelativePath] = document
		}
	}
}

func matchesEffectiveContent(document Document, content []byte) bool {
	effective := revisionByID(document, document.EffectiveRevisionID)
	return effective != nil && effective.Size == int64(len(content)) &&
		effective.ContentHash == contentHash(content)
}

func (watcher *Watcher) scanStableFiles(
	ctx context.Context,
	activeByPath map[string]Document,
) (map[string][]byte, error) {
	var published publishedFiles
	result := map[string][]byte{}
	err := filepath.WalkDir(watcher.filesRoot, func(
		path string,
		entry os.DirEntry,
		walkErr error,
	) error {
		if walkErr != nil {
			return walkErr
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if path == watcher.filesRoot {
			return nil
		}
		if pathHasReparsePoint(path) {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			watcher.emit(WatchEvent{
				Path: path, Err: ErrUnsafeFilePath,
			})
			return nil
		}
		if entry.IsDir() {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			watcher.emit(WatchEvent{
				Path: path, Err: ErrUnsafeFilePath,
			})
			return nil
		}
		if info.Size() < 0 || info.Size() > watcher.maxSize {
			watcher.emit(WatchEvent{
				Path: path,
				Err:  errors.New("filehistory.watcher_file_too_large"),
			})
			return nil
		}
		relative, err := filepath.Rel(watcher.filesRoot, path)
		if err != nil {
			return err
		}
		relative = filepath.ToSlash(relative)
		if normalized, normalizeErr := normalizePath(relative); normalizeErr != nil || normalized != relative {
			watcher.emit(WatchEvent{
				Path: relative, Err: ErrUnsafeFilePath,
			})
			return nil
		}
		key, err := windowsPathKey(relative)
		if err != nil {
			return err
		}
		var atRead *publishedFiles
		if _, tracked := activeByPath[key]; !tracked {
			atRead = &published
		}
		content, err := watcher.stableRead(ctx, path, atRead, nil)
		if err != nil {
			watcher.emit(WatchEvent{Path: relative, Err: err})
			return nil
		}
		// A successful import can materialize a new file after List but
		// before this read. Only its unchanged publication is a no-op.
		// Never use that identity to authorize a write or clear a pending event.
		if atRead != nil && matchesEffectiveContent(atRead.byPath[relative], content) {
			return nil
		}
		result[relative] = content
		return nil
	})
	return result, err
}

func (watcher *Watcher) stableRead(
	ctx context.Context,
	path string,
	atRead *publishedFiles,
	observed *FileObservation,
) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	// The history read lock excludes the materializer's staged/rollback
	// transient states, which Save and Restore apply while holding the write
	// lock across their commit boundary. Ponytail: this per-file global
	// history lock lets bounded IO block commits; switch to per-document
	// synchronization only if real commit contention shows up.
	watcher.ingestor.service.mu.RLock()
	defer watcher.ingestor.service.mu.RUnlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if atRead != nil {
		atRead.refreshLocked(watcher.ingestor.service)
	}
	if observed != nil && observed.move {
		m := watcher.ingestor.service.materializer
		if m == nil {
			return nil, ErrStateCorrupt
		}
		info, err := m.observedFile(observed.source.ExpectedPath)
		if err != nil {
			return nil, err
		}
		observed.original = info
	}
	for attempt := 0; attempt < 3; attempt++ {
		before, err := os.Stat(path)
		if err != nil || !before.Mode().IsRegular() ||
			before.Size() < 0 || before.Size() > watcher.maxSize {
			return nil, errors.Join(
				errors.New("filehistory.watcher_unstable_file"),
				err,
			)
		}
		file, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		if observed != nil {
			observed.target, err = file.Stat()
			if err != nil {
				return nil, errors.Join(err, file.Close())
			}
		}
		content, readErr := io.ReadAll(io.LimitReader(file, watcher.maxSize+1))
		closeErr := file.Close()
		if err := errors.Join(readErr, closeErr); err != nil {
			return nil, err
		}
		if int64(len(content)) > watcher.maxSize {
			return nil, errors.New("filehistory.watcher_file_too_large")
		}
		after, err := os.Stat(path)
		if observed != nil && (err != nil || !os.SameFile(observed.target, after)) {
			return nil, errors.Join(ErrPathStale, err)
		}
		if err == nil &&
			before.Size() == after.Size() &&
			before.ModTime() == after.ModTime() {
			return bytes.Clone(content), nil
		}
		timer := time.NewTimer(watcherStabilityDelay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
	return nil, errors.New("filehistory.watcher_unstable_file")
}

func (watcher *Watcher) emit(event WatchEvent) {
	if watcher.onEvent != nil {
		watcher.onEvent(event)
	}
}

func watcherPath(relative string) string {
	return strings.TrimSpace(filepath.ToSlash(relative))
}
