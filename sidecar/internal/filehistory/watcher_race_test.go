package filehistory

// Watcher race regressions. Seam: scanStableFiles walks the files root
// lexically, so "a.txt" is snapshotted into the scan map strictly before
// "zz-oversize.bin" trips the synchronous file-too-large WatchEvent inside
// the walk; the seam callback runs between the snapshot and Rescan's
// List/Ingest pass.

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/google/uuid"
	"github.com/vibetable/vibetable/sidecar/internal/protocolv2"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

const raceOversize = "0123456789abcdef0123456789abcdef"

type raceSeam struct {
	events []WatchEvent
	inject func()
	fired  bool
}

func (seam *raceSeam) record(event WatchEvent) {
	seam.events = append(seam.events, event)
	if event.Err != nil &&
		filepath.Base(event.Path) == "zz-oversize.bin" &&
		!seam.fired &&
		seam.inject != nil {
		seam.fired = true
		seam.inject()
	}
}

func raceSetup(t *testing.T) (historyFixture, string, string) {
	t.Helper()
	fixture := newHistoryFixture(t)
	tempRoot := t.TempDir()
	filesRoot := filepath.Join(tempRoot, "files")
	journalRoot := filepath.Join(tempRoot, "journal")
	for _, root := range []string{filesRoot, journalRoot} {
		if err := os.MkdirAll(root, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(
		filepath.Join(filesRoot, "zz-oversize.bin"),
		[]byte(raceOversize), 0o600,
	); err != nil {
		t.Fatal(err)
	}
	materializer, err := OpenMaterializer(
		filesRoot, journalRoot, fixture.repository,
	)
	if err != nil {
		t.Fatal(err)
	}
	fixture.service.materializer = materializer
	return fixture, filesRoot, journalRoot
}

func raceWatcher(
	t *testing.T,
	fixture historyFixture,
	filesRoot string,
	seam *raceSeam,
) *Watcher {
	t.Helper()
	ingestor, err := NewIngestor(fixture.service, nil)
	if err != nil {
		t.Fatal(err)
	}
	watcher, err := NewWatcher(
		filesRoot,
		ingestor,
		func() writecoordinator.Token { return fixture.token },
		seam.record,
		nil,
	)
	if err != nil {
		t.Fatal(err)
	}
	watcher.maxSize = 8
	return watcher
}

func raceWriteDisk(t *testing.T, filesRoot string, content string) {
	t.Helper()
	if err := os.WriteFile(
		filepath.Join(filesRoot, "a.txt"), []byte(content), 0o600,
	); err != nil {
		t.Fatal(err)
	}
}

func raceReadDisk(t *testing.T, filesRoot string) string {
	t.Helper()
	content, err := os.ReadFile(filepath.Join(filesRoot, "a.txt"))
	if err != nil {
		t.Fatal(err)
	}
	return string(content)
}

func raceSaveFormal(
	t *testing.T,
	fixture historyFixture,
	documentID string,
	content string,
) Revision {
	t.Helper()
	result, err := fixture.save(context.Background(), SaveRequest{
		Token: fixture.token, DocumentID: documentID,
		Path: "a.txt", Kind: RevisionFormal, Content: []byte(content),
	})
	if err != nil {
		t.Fatal(err)
	}
	return result.Revision
}

func raceEffective(t *testing.T, fixture historyFixture) Revision {
	t.Helper()
	for _, document := range fixture.service.List() {
		if document.RelativePath != "a.txt" {
			continue
		}
		effective := revisionByID(
			document, document.EffectiveRevisionID,
		)
		if effective == nil {
			t.Fatal("a.txt has no effective revision")
		}
		return *effective
	}
	t.Fatal("a.txt document missing")
	return Revision{}
}

// firstErrNotifyContext reports the first Err() call so the test can
// cancel only after the pre-lock check has already passed with a live
// context. Its fields are touched only by the reader goroutine.
type firstErrNotifyContext struct {
	context.Context
	firstErr chan struct{}
	notified bool
}

func (ctx *firstErrNotifyContext) Err() error {
	err := ctx.Context.Err()
	if !ctx.notified {
		ctx.notified = true
		close(ctx.firstErr)
	}
	return err
}

// A stable read on an already-cancelled context returns before any IO, and
// a cancellation landing while the read queues for the history read lock is
// honored once the lock is granted.
func TestWatcherStableReadCancellation(t *testing.T) {
	t.Run("pre-cancelled", func(t *testing.T) {
		fixture, filesRoot, _ := raceSetup(t)
		raceWriteDisk(t, filesRoot, "data")
		watcher := raceWatcher(t, fixture, filesRoot, &raceSeam{})
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		content, err := watcher.ReadStable(ctx, "a.txt")
		if !errors.Is(err, context.Canceled) || content != nil {
			t.Fatalf(
				"pre-cancelled read = (%#v, %v); want (nil, context.Canceled)",
				content, err,
			)
		}
	})
	t.Run("cancelled-while-waiting-for-read-lock", func(t *testing.T) {
		fixture, filesRoot, _ := raceSetup(t)
		raceWriteDisk(t, filesRoot, "data")
		watcher := raceWatcher(t, fixture, filesRoot, &raceSeam{})
		parent, cancel := context.WithCancel(context.Background())
		defer cancel()
		ctx := &firstErrNotifyContext{
			Context: parent, firstErr: make(chan struct{}),
		}
		type readOutcome struct {
			content []byte
			err     error
		}
		outcome := make(chan readOutcome, 1)
		fixture.service.mu.Lock()
		go func() {
			content, err := watcher.ReadStable(ctx, "a.txt")
			outcome <- readOutcome{content: content, err: err}
		}()
		<-ctx.firstErr // pre-lock check passed with a live context
		cancel()
		fixture.service.mu.Unlock() // the reader acquires the lock only now
		result := <-outcome
		if !errors.Is(result.err, context.Canceled) ||
			result.content != nil {
			t.Fatalf(
				"cancelled lock-wait read = (%#v, %v); "+
					"want (nil, context.Canceled)",
				result.content, result.err,
			)
		}
	})
}

// Both names are imported with the same bytes during one scan. The root
// file was read before publication; the subdirectory is enumerated after it.
func TestWatcherImportAtReadBoundary(t *testing.T) {
	for _, edit := range []bool{false, true} {
		name := "unchanged"
		if edit {
			name = "edited after import"
		}
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			fixture, root, _ := raceSetup(t)
			raceWriteDisk(t, root, "same")
			if err := os.Mkdir(filepath.Join(root, "zzz"), 0o700); err != nil {
				t.Fatal(err)
			}
			const nested = "zzz/a.txt"
			target := filepath.Join(root, filepath.FromSlash(nested))
			expected := "same"
			imports := map[string]Document{}
			seam := &raceSeam{}
			seam.inject = func() {
				if err := os.Rename(filepath.Join(root, "a.txt"), filepath.Join(filepath.Dir(root), "outside.txt")); err != nil {
					t.Fatal(err)
				}
				for _, path := range []string{"a.txt", nested} {
					result, err := fixture.save(ctx, SaveRequest{
						Token: fixture.token, DocumentID: uuid.NewString(), CreateOnly: true,
						Path: path, Kind: RevisionFormal, Content: []byte("same"),
					})
					if err != nil {
						t.Fatal(err)
					}
					imports[path] = result.Document
				}
				if edit {
					expected = "edit"
					if err := os.WriteFile(target, []byte(expected), 0o600); err != nil {
						t.Fatal(err)
					}
				}
			}
			watcher := raceWatcher(t, fixture, root, seam)
			if err := watcher.Rescan(ctx); err != nil {
				t.Fatal(err)
			}
			documents := fixture.service.List()
			if !seam.fired || len(documents) != 2 || raceReadDisk(t, root) != "same" {
				t.Fatalf("expected both imports, got %#v", documents)
			}
			for _, document := range documents {
				original := imports[document.RelativePath]
				if document.DocumentID != original.DocumentID || len(document.Revisions) != 1 ||
					document.EffectiveRevisionID != original.EffectiveRevisionID {
					t.Fatalf("scan changed the import: %#v", document)
				}
			}
			if data, err := os.ReadFile(target); err != nil || string(data) != expected {
				t.Fatalf("nested bytes = %q, err = %v", data, err)
			}
			want := map[string]string{"a.txt": "same"}
			if edit {
				want[nested] = expected
			}
			for _, event := range seam.events {
				if filepath.Base(event.Path) == "zz-oversize.bin" && event.Err != nil {
					continue
				}
				content, needed := want[event.Path]
				if !needed || event.Err != nil || event.Mutated || event.Missing || event.Confirmation == nil ||
					len(event.Confirmation.CandidateDocumentIDs) != 1 ||
					event.Confirmation.CandidateDocumentIDs[0] != imports[event.Path].DocumentID ||
					event.ObservedContentHash != contentHash([]byte(content)) {
					t.Fatalf("unexpected scan event for %q: %#v", event.Path, event)
				}
				delete(want, event.Path)
			}
			if len(want) != 0 {
				t.Fatalf("missing identity confirmation for %v", want)
			}
		})
	}
}

// A different file accepted earlier in this scan cannot repair away bytes
// that still await identification, or resurrect a file awaiting confirmation.
func TestWatcherSavePreservesOtherExternalChanges(t *testing.T) {
	for _, tracked := range []bool{false, true} {
		name := "new"
		if tracked {
			name = "tracked"
		}
		t.Run(name, func(t *testing.T) {
			ctx := t.Context()
			fixture, root, _ := raceSetup(t)
			const nested = "zzz/a.txt"
			if err := os.Mkdir(filepath.Join(root, "zzz"), 0o700); err != nil {
				t.Fatal(err)
			}
			save := func(path, content string) Document {
				r, err := fixture.save(ctx, SaveRequest{
					Token: fixture.token, DocumentID: uuid.NewString(), CreateOnly: true, Path: path,
					Kind: RevisionFormal, Content: []byte(content),
				})
				if err != nil {
					t.Fatal(err)
				}
				return r.Document
			}
			var prior, imported Document
			if tracked {
				prior = save("a.txt", "initial")
			}
			gone := save("gone.txt", "gone")
			if err := os.Remove(filepath.Join(root, "gone.txt")); err != nil {
				t.Fatal(err)
			}
			raceWriteDisk(t, root, "solo")
			seam := &raceSeam{}
			seam.inject = func() {
				imported = save(nested, "same")
				if err := os.WriteFile(filepath.Join(root, "zzz", "a.txt"), []byte("edit"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if err := raceWatcher(t, fixture, root, seam).Rescan(ctx); err != nil {
				t.Fatal(err)
			}
			assertMaterializedContent(t, root, nested, "edit")
			if _, err := os.Lstat(filepath.Join(root, "gone.txt")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("missing file was recreated: %v", err)
			}
			assertMaterializedContent(t, root, "a.txt", "solo")
			if len(fixture.service.List()) != 3 {
				t.Fatal("expected exactly three documents after the scan")
			}
			effective := raceEffective(t, fixture)
			if effective.Kind != RevisionAutosave || effective.ContentHash != contentHash([]byte("solo")) ||
				(tracked && (effective.DocumentID != prior.DocumentID || effective.ParentRevisionID == nil ||
					*effective.ParentRevisionID != prior.EffectiveRevisionID)) ||
				(!tracked && effective.ParentRevisionID != nil) {
				t.Fatalf("unexpected ingestion: %#v", effective)
			}
			pending := map[string]Document{nested: imported, "gone.txt": gone}
			for _, event := range seam.events {
				if event.Path == "a.txt" && event.Mutated && event.Err == nil ||
					filepath.Base(event.Path) == "zz-oversize.bin" && event.Err != nil {
					continue
				}
				original, ok := pending[event.Path]
				if !ok || event.Confirmation == nil || event.Mutated || event.Err != nil ||
					len(event.Confirmation.CandidateDocumentIDs) != 1 ||
					event.Confirmation.CandidateDocumentIDs[0] != original.DocumentID ||
					event.Missing != (event.Path == "gone.txt") ||
					(!event.Missing && (event.ObservedSize != 4 || event.ObservedContentHash != contentHash([]byte("edit")))) {
					t.Fatalf("wrong confirmation: %#v", event)
				}
				doc, err := fixture.service.Inspect(original.DocumentID)
				if err != nil || doc.RelativePath != event.Path || doc.Status != DocumentActive ||
					doc.EffectiveRevisionID != original.EffectiveRevisionID || len(doc.Revisions) != 1 {
					t.Fatalf("unconfirmed history changed: %#v, %v", doc, err)
				}
				delete(pending, event.Path)
			}
			if len(pending) != 0 {
				t.Fatalf("missing confirmations: %v", pending)
			}
		})
	}
}

// A file snapshot taken before a mid-scan formal commit must never replace
// the racing revision as effective or materialize its stale bytes back over
// the newly committed content.
func TestWatcherRescanStaleSnapshotNeverBindsMidScanFormalCommit(t *testing.T) {
	for _, kind := range []string{
		"formal-save", "restore", "untracked-import",
	} {
		t.Run(kind, func(t *testing.T) {
			fixture, filesRoot, _ := raceSetup(t)
			documentID := uuid.NewString()
			var first, racing Revision
			var racingContent string
			switch kind {
			case "formal-save":
				first = raceSaveFormal(t, fixture, documentID, "orig")
				racingContent = "upg1"
			case "restore":
				first = raceSaveFormal(t, fixture, documentID, "old1")
				raceSaveFormal(t, fixture, documentID, "new1")
				racingContent = "old1"
			case "untracked-import":
				raceWriteDisk(t, filesRoot, "orig")
				racingContent = "upg1"
			}
			seam := &raceSeam{}
			seam.inject = func() {
				switch kind {
				case "formal-save":
					racing = raceSaveFormal(
						t, fixture, documentID, "upg1",
					)
				case "restore":
					result, err := fixture.restore(
						context.Background(),
						RestoreRequest{
							Token:            fixture.token,
							DocumentID:       documentID,
							TargetRevisionID: first.RevisionID,
						},
					)
					if err != nil {
						t.Fatal(err)
					}
					racing = result.Revision
				case "untracked-import":
					imported := uuid.NewString()
					raceSaveFormal(t, fixture, imported, "orig")
					racing = raceSaveFormal(t, fixture, imported, "upg1")
				}
			}
			watcher := raceWatcher(t, fixture, filesRoot, seam)
			if err := watcher.Rescan(context.Background()); err != nil {
				t.Fatal(err)
			}
			if !seam.fired || racing.RevisionID == "" {
				t.Fatalf(
					"seam did not fire or racing commit missing: fired=%v "+
						"events=%#v", seam.fired, seam.events,
				)
			}
			effective := raceEffective(t, fixture)
			if effective.RevisionID != racing.RevisionID ||
				effective.ContentHash != racing.ContentHash {
				t.Fatalf(
					"stale snapshot beat racing commit: effective=%s/%s "+
						"want=%s/%s; events=%#v",
					effective.RevisionID, effective.ContentHash,
					racing.RevisionID, racing.ContentHash, seam.events,
				)
			}
			if disk := raceReadDisk(t, filesRoot); disk != racingContent {
				t.Fatalf(
					"materialized disk=%q want racing content %q",
					disk, racingContent,
				)
			}
		})
	}
}

// True external edits (with no racing transaction) must still be ingested
// as watcher autosaves, including an external revert to historical bytes.
func TestWatcherRescanStillAutosavesTrueExternalChanges(t *testing.T) {
	cases := []struct {
		name      string
		revisions []string
		disk      string
	}{
		{"external-change", []string{"orig"}, "ext1"},
		{"external-revert", []string{"old1", "new1"}, "old1"},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			fixture, filesRoot, _ := raceSetup(t)
			documentID := uuid.NewString()
			var parent Revision
			for _, content := range testCase.revisions {
				parent = raceSaveFormal(t, fixture, documentID, content)
			}
			raceWriteDisk(t, filesRoot, testCase.disk)
			watcher := raceWatcher(t, fixture, filesRoot, &raceSeam{})
			if err := watcher.Rescan(context.Background()); err != nil {
				t.Fatal(err)
			}
			effective := raceEffective(t, fixture)
			if effective.Kind != RevisionAutosave ||
				effective.ContentHash != contentHash([]byte(testCase.disk)) ||
				effective.CreatedBy != "workspace-file-watcher" ||
				effective.ParentRevisionID == nil ||
				*effective.ParentRevisionID != parent.RevisionID {
				t.Fatalf(
					"external change %q was not autosaved: %#v",
					testCase.disk, effective,
				)
			}
			if disk := raceReadDisk(t, filesRoot); disk != testCase.disk {
				t.Fatalf("post-autosave disk=%q want %q",
					disk, testCase.disk)
			}
		})
	}
}

func TestWatcherDoesNotTreatMissingRootAsEmptyScan(t *testing.T) {
	f, root, _ := raceSetup(t)
	seam := &raceSeam{}
	watcher := raceWatcher(t, f, root, seam)
	rev := raceSaveFormal(t, f, testDocumentOne, "saved")
	head := f.service.Root()
	for _, name := range []string{"a.txt", "zz-oversize.bin", ""} {
		if err := os.Remove(filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}
	if err := watcher.Rescan(t.Context()); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("lost files root should fail the scan: %v", err)
	}
	doc, err := f.service.Inspect(testDocumentOne)
	if err != nil || f.service.Root() != head || doc.EffectiveRevisionID != rev.RevisionID || len(seam.events) != 0 {
		t.Fatalf("missing root changed history or emitted per-file observations: %v %v", err, seam.events)
	}
}

func TestObservationMustNotRemoveAnActiveLeaf(t *testing.T) {
	f, root, _ := raceSetup(t)
	rev := raceSaveFormal(t, f, testDocumentOne, "saved")
	doc, err := f.service.Inspect(testDocumentOne)
	if err != nil {
		t.Fatal(err)
	}
	m := f.service.materializer
	err = m.prepareLeaves(t.Context(), writecoordinator.WriteIntent{}, map[string]Document{rev.DocumentID: doc}, nil, observeFile)
	if !errors.Is(err, ErrStateCorrupt) {
		t.Fatalf("an observation prepared removal: %v", err)
	}
	if _, err := os.Lstat(m.journalPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected journal after a rejected observation: %v", err)
	}
	assertMaterializedContent(t, root, doc.RelativePath, "saved")
}

func TestRepairCannotUseAnInvalidPathOrAFileAsAParent(t *testing.T) {
	f, root, _ := raceSetup(t)
	raceSaveFormal(t, f, testDocumentOne, "keep")
	for _, relative := range []string{"../a.txt", "a.txt/extra.txt"} {
		if _, _, err := f.service.materializer.workingFile(relative); !errors.Is(err, ErrUnsafeFilePath) {
			t.Errorf("unsafe repair %q: %v", relative, err)
		}
	}
	assertMaterializedContent(t, root, "a.txt", "keep")
}

func TestConfirmedPublicationConflictPreservesExternalFiles(t *testing.T) {
	t.Run("relink", func(t *testing.T) { checkLatePublicationConflict(t, "relink", true) })
	t.Run("delete then repair", func(t *testing.T) { checkLatePublicationConflict(t, "delete", true) })
	t.Run("delete edited target then repair", func(t *testing.T) { checkLatePublicationConflict(t, "edited", true) })
	t.Run("relink edited target then repair", func(t *testing.T) { checkLatePublicationConflict(t, "edited-relink", true) })
	t.Run("only deleted path reappears", func(t *testing.T) { checkLatePublicationConflict(t, "delete", false) })
	t.Run("confirm missing then repair", func(t *testing.T) { checkLatePublicationConflict(t, "confirm", true) })
}

func checkLatePublicationConflict(t *testing.T, action string, both bool) {
	t.Helper()
	ctx := t.Context()
	f, root, _ := raceSetup(t)
	first := raceSaveFormal(t, f, testDocumentOne, "first")
	last, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentTwo,
		Path: "z.txt", Kind: RevisionFormal, Content: []byte("last")})
	if err != nil {
		t.Fatal(err)
	}
	before := f.service.Root()
	for _, name := range []string{"a.txt", "z.txt"} {
		if name == "a.txt" && (action == "edited" || action == "edited-relink") {
			raceWriteDisk(t, root, "draft")
			continue
		}
		if err := os.Remove(filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}
	// Opening the last object happens after both destinations were inspected.
	f.service.materializer.repository = &restoreReadFailureRepository{
		Repository: f.repository, target: last.Revision.ObjectID,
		beforeOpen: func() {
			for _, name := range []string{"a.txt", "z.txt"} {
				if !both && name == "z.txt" {
					continue
				}
				if err := os.WriteFile(filepath.Join(root, name), []byte("external "+name), 0600); err != nil {
					t.Fatal(err)
				}
			}
		},
	}
	want := ErrPathConflict
	switch action {
	case "confirm":
		want = ErrPathStale
		_, err = f.service.ConfirmMissing(ctx, f.token, first.DocumentID, stringRef(first.RevisionID), "a.txt")
	case "edited-relink":
		_, err = f.save(ctx, SaveRequest{Token: f.token, DocumentID: first.DocumentID,
			ExpectedEffectiveRevision: stringRef(first.RevisionID), Kind: RevisionFormal, Content: []byte("first")})
	case "delete", "edited":
		_, err = f.service.Delete(ctx, f.token, first.DocumentID, stringRef(first.RevisionID), "a.txt")
	case "relink":
		_, err = f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentTwo,
			ExpectedEffectiveRevision: stringRef(last.Revision.RevisionID), Kind: RevisionFormal, Content: []byte("last")})
	default:
		t.Fatal(action)
	}
	if !errors.Is(err, want) || f.service.Root() != before {
		t.Fatalf("conflicted publication: %v, root changed: %v", err, f.service.Root() != before)
	}
	assertUnchanged := func(service *Service) {
		t.Helper()
		for _, r := range []Revision{first, last.Revision} {
			doc, err := service.Inspect(r.DocumentID)
			if err != nil || doc.Status != DocumentActive || doc.EffectiveRevisionID != r.RevisionID || len(doc.Revisions) != 1 {
				t.Fatalf("conflict changed history: %#v, %v", doc, err)
			}
			if !both && doc.RelativePath == "z.txt" {
				if _, err := os.Lstat(filepath.Join(root, doc.RelativePath)); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("unexpected repair after conflict: %v", err)
				}
				continue
			}
			assertMaterializedContent(t, root, doc.RelativePath, "external "+doc.RelativePath)
		}
	}
	assertUnchanged(f.service)
	reopened, err := OpenCurrent(ctx, f.repository, f.coordinator, f.service.headStore, WithMaterializer(f.service.materializer))
	if err != nil || reopened.Root() != before {
		t.Fatalf("reopen after rejected publication: %v", err)
	}
	assertUnchanged(reopened)
}

func TestConfirmedPublicationRepairsOnlyUnoccupiedMissingLeaves(t *testing.T) {
	for _, late := range []bool{false, true} {
		name := "repair"
		if late {
			name = "later occupant"
		}
		t.Run(name, func(t *testing.T) {
			ctx := t.Context()
			fixture, root, _ := raceSetup(t)
			rev := raceSaveFormal(t, fixture, testDocumentOne, "before")
			other, err := fixture.save(ctx, SaveRequest{
				Token: fixture.token, DocumentID: testDocumentTwo, Path: "absent.txt", Kind: RevisionFormal, Content: []byte("source"),
			})
			if err != nil {
				t.Fatal(err)
			}
			missing := filepath.Join(root, "absent.txt")
			if err := os.Remove(missing); err != nil {
				t.Fatal(err)
			}
			raceWriteDisk(t, root, "edited")
			if late {
				m := fixture.service.materializer
				current := fixture.service.documents
				intent := writecoordinator.WriteIntent{Token: fixture.token, MutationRevision: 3}
				err := m.prepareTransaction(ctx, intent, func(tx string) ([]materializerOperation, error) {
					ops, err := m.plan(ctx, current, current, reconcileFiles, tx)
					if err != nil || len(ops) != 1 || ops[0].Path != "absent.txt" {
						t.Fatalf("repair plan: %#v, %v", ops, err)
					}
					checkFileStep(t, os.WriteFile(missing, []byte("late"), 0o600))
					return ops, nil
				})
				if !errors.Is(err, ErrPathConflict) {
					t.Fatalf("late occupant was not protected: %v", err)
				}
				assertMaterializedContent(t, root, "absent.txt", "late")
			} else {
				_, err := fixture.save(ctx, SaveRequest{
					Token: fixture.token, DocumentID: uuid.NewString(), Path: "added.txt", Kind: RevisionFormal, Content: []byte("added"),
				})
				if err != nil {
					t.Fatal(err)
				}
				assertMaterializedContent(t, root, "absent.txt", "source")
				assertMaterializedContent(t, root, "added.txt", "added")
			}
			assertMaterializedContent(t, root, "a.txt", "edited")
			for _, original := range []Revision{rev, other.Revision} {
				doc, err := fixture.service.Inspect(original.DocumentID)
				if err != nil || doc.EffectiveRevisionID != original.RevisionID || len(doc.Revisions) != 1 {
					t.Fatalf("unchanged document: %#v, %v", doc, err)
				}
			}
		})
	}
}

// The first stable observation remains history, never an instruction to
// rewrite a later external edit or to recreate a subsequently removed file.
func TestWatcherPreservesNewerDiskSave(t *testing.T) {
	for _, removed := range []bool{false, true} {
		name := "second save"
		if removed {
			name = "removed"
		}
		t.Run(name, func(t *testing.T) {
			fixture, root, _ := raceSetup(t)
			first := raceSaveFormal(t, fixture, uuid.NewString(), "orig")
			raceWriteDisk(t, root, "ext1")
			seam := &raceSeam{inject: func() {
				if removed {
					if err := os.Remove(filepath.Join(root, "a.txt")); err != nil {
						t.Fatal(err)
					}
				} else {
					raceWriteDisk(t, root, "ext2")
				}
			}}
			watcher := raceWatcher(t, fixture, root, seam)
			if err := watcher.Rescan(t.Context()); err != nil {
				t.Fatal(err)
			}
			effective := raceEffective(t, fixture)
			if effective.ContentHash != contentHash([]byte("ext1")) || effective.ParentRevisionID == nil || *effective.ParentRevisionID != first.RevisionID {
				t.Fatalf("missing stable observation: %#v", effective)
			}
			if removed {
				if _, err := os.Lstat(filepath.Join(root, "a.txt")); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("removed file was recreated: %v", err)
				}
			} else {
				assertMaterializedContent(t, root, "a.txt", "ext2")
			}
			seam.events = nil
			if err := watcher.Rescan(t.Context()); err != nil {
				t.Fatal(err)
			}
			latest := raceEffective(t, fixture)
			if removed {
				for _, event := range seam.events {
					if event.Path == "a.txt" && event.Missing && event.Confirmation != nil &&
						len(event.Confirmation.CandidateDocumentIDs) == 1 &&
						event.Confirmation.CandidateDocumentIDs[0] == first.DocumentID &&
						latest.RevisionID == effective.RevisionID {
						return
					}
				}
				t.Fatalf("missing change not confirmed: %#v", seam.events)
			}
			if latest.DocumentID != first.DocumentID || latest.ContentHash != contentHash([]byte("ext2")) ||
				latest.ParentRevisionID == nil || *latest.ParentRevisionID != effective.RevisionID {
				t.Fatalf("latest external edit lost: %#v", latest)
			}
			assertMaterializedContent(t, root, "a.txt", "ext2")
		})
	}
}

// A rejected receipt must leave the old head and the newest disk bytes
// intact. The next scan should recover that newer edit, without requiring
// the watcher to reinstall an earlier observation first.
func TestWatcherIngestRollbackKeepsOldRootAndMaterializationConsistent(
	t *testing.T,
) {
	ctx := context.Background()
	fixture, filesRoot, journalRoot := raceSetup(t)
	headStore, err := OpenPersistentHeadStore(
		filepath.Join(filepath.Dir(filesRoot), "filehistory-head.db"),
	)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = headStore.Close() })
	fixture.service.headStore = headStore

	documentID := uuid.NewString()
	first := raceSaveFormal(t, fixture, documentID, "orig")
	head, found, err := headStore.Load(ctx, testWorkspaceID)
	if err != nil || !found {
		t.Fatalf("head load failed: found=%v err=%v", found, err)
	}
	raceWriteDisk(t, filesRoot, "ext1")
	seam := &raceSeam{}
	seam.inject = func() { raceWriteDisk(t, filesRoot, "ext2") }
	watcher := raceWatcher(t, fixture, filesRoot, seam)

	builderCalled := false
	builderContext, err := WithOperationReceiptBuilder(
		ctx,
		func(Publication) (protocolv2.OperationReceipt, error) {
			builderCalled = true
			if disk := raceReadDisk(t, filesRoot); disk != "ext2" {
				t.Errorf("receipt observed rewritten external content %q", disk)
			}
			return protocolv2.OperationReceipt{},
				errors.New("race-test receipt failure")
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	if err := watcher.Rescan(builderContext); err != nil {
		t.Fatal(err)
	}
	if !builderCalled {
		t.Fatal("receipt builder never invoked; ingest failed elsewhere")
	}

	for _, document := range fixture.service.List() {
		if document.RelativePath != "a.txt" {
			continue
		}
		if len(document.Revisions) != 1 ||
			document.EffectiveRevisionID != first.RevisionID {
			t.Fatalf("failed ingest mutated revisions: %#v", document)
		}
	}
	after, _, loadErr := headStore.Load(ctx, testWorkspaceID)
	if loadErr != nil || after != head {
		t.Fatalf(
			"failed ingest moved head: before=%#v after=%#v err=%v",
			head, after, loadErr,
		)
	}
	if disk := raceReadDisk(t, filesRoot); disk != "ext2" {
		t.Fatalf("rollback left disk=%q; want restored external bytes ext2",
			disk)
	}
	if _, err := os.Lstat(
		filepath.Join(journalRoot, "journal.json"),
	); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("journal survived rollback: %v", err)
	}
	foundIngestError := false
	for _, event := range seam.events {
		if event.Path == "a.txt" && event.Err != nil {
			foundIngestError = true
		}
	}
	if !foundIngestError {
		t.Fatalf("no ingest error event after failed save: %#v",
			seam.events)
	}

	if err := watcher.Rescan(ctx); err != nil {
		t.Fatal(err)
	}
	effective := raceEffective(t, fixture)
	if effective.Kind != RevisionAutosave ||
		effective.ContentHash != contentHash([]byte("ext2")) ||
		effective.CreatedBy != "workspace-file-watcher" ||
		effective.ParentRevisionID == nil ||
		*effective.ParentRevisionID != first.RevisionID {
		t.Fatalf("follow-up rescan did not autosave external bytes: %#v",
			effective,
		)
	}
	if disk := raceReadDisk(t, filesRoot); disk != "ext2" {
		t.Fatalf("post-autosave disk=%q want ext2", disk)
	}
}
