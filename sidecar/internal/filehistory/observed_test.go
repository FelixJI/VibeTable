package filehistory

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func confirmedSave(f historyFixture) SaveRequest {
	return SaveRequest{Token: f.token, DocumentID: testDocumentTwo, Kind: RevisionAutosave,
		MimeType: "text/plain", CreatedBy: "test", DeviceID: testDeviceID}
}

func TestConfirmedObservationRechecksAuthority(t *testing.T) {
	for _, scenario := range []string{"copy revision", "copy deleted", "move renamed", "registered target", "reserved target"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := t.Context()
			f, files, _ := raceSetup(t)
			first := raceSaveFormal(t, f, testDocumentOne, "same")
			checkFileStep(t, os.WriteFile(filepath.Join(files, "z.txt"), []byte("same"), 0600))
			source, err := f.service.Inspect(first.DocumentID)
			checkFileStep(t, err)
			w := raceWatcher(t, f, files, &raceSeam{})
			move := scenario == "move renamed"
			candidate := &source
			if scenario == "registered target" || scenario == "reserved target" {
				candidate = nil
			}
			o, err := w.ReadForConfirmation(ctx, "z.txt", candidate, move)
			checkFileStep(t, err)
			// Change the authority between the stable observation and the
			// confirmation. Identical bytes do not carry document authority.
			var want error
			switch scenario {
			case "copy revision":
				_, err = f.save(ctx, SaveRequest{Token: f.token, DocumentID: first.DocumentID,
					ExpectedEffectiveRevision: &first.RevisionID, Kind: RevisionFormal, Content: []byte("same")})
				want = ErrRevisionConflict
			case "copy deleted":
				_, err = f.service.Delete(ctx, f.token, first.DocumentID, &first.RevisionID)
				want = ErrDocumentNotFound
			case "move renamed":
				_, err = f.service.Rename(ctx, f.token, first.DocumentID, "moved.txt", &first.RevisionID)
				want = ErrPathStale
			default:
				var other SaveResult
				other, err = f.save(ctx, SaveRequest{Token: f.token, DocumentID: "66666666-6666-4666-8666-666666666666",
					Path: "z.txt", Kind: RevisionFormal, Content: []byte("same")})
				checkFileStep(t, err)
				if scenario == "reserved target" {
					_, err = f.service.Delete(ctx, f.token, other.Document.DocumentID, &other.Revision.RevisionID)
					checkFileStep(t, err)
					err = os.WriteFile(filepath.Join(files, "z.txt"), []byte("same"), 0600)
				}
				want = ErrPathConflict
			}
			checkFileStep(t, err)
			before, docs := f.service.Root(), f.service.List()
			if move {
				_, err = f.service.ConfirmMove(ctx, f.token, o)
			} else {
				_, err = f.service.ConfirmFile(ctx, confirmedSave(f), o)
			}
			if !errors.Is(err, want) || f.service.Root() != before || !reflect.DeepEqual(docs, f.service.List()) {
				t.Fatalf("stale observation changed authority: err=%v, want %v", err, want)
			}
			assertMaterializedContent(t, files, "z.txt", "same")
			if move {
				assertMaterializedContent(t, files, "moved.txt", "same")
			}
		})
	}
}

func TestConfirmedObservationRechecksAfterRepairRead(t *testing.T) {
	for _, scenario := range []string{"target edited", "target removed", "source returned"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := t.Context()
			f, files, journal := raceSetup(t)
			first := raceSaveFormal(t, f, testDocumentOne, "same")
			repair, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: "66666666-6666-4666-8666-666666666666",
				Path: "r.txt", Kind: RevisionFormal, Content: []byte("repair")})
			checkFileStep(t, err)
			source, err := f.service.Inspect(first.DocumentID)
			checkFileStep(t, err)
			target := filepath.Join(files, "z.txt")
			missing := filepath.Join(files, "r.txt")
			checkFileStep(t, os.Remove(missing))
			move := scenario == "source returned"
			if move {
				checkFileStep(t, os.Rename(filepath.Join(files, "a.txt"), target))
			} else {
				checkFileStep(t, os.WriteFile(target, []byte("same"), 0600))
			}
			before, docs := f.service.Root(), f.service.List()
			w := raceWatcher(t, f, files, &raceSeam{})
			o, err := w.ReadForConfirmation(ctx, "z.txt", &source, move)
			checkFileStep(t, err)
			opened := false
			f.service.materializer.repository = &restoreReadFailureRepository{
				Repository: f.repository, target: repair.Revision.ObjectID, beforeOpen: func() {
					opened = true
					switch scenario {
					case "source returned":
						raceWriteDisk(t, files, "new")
					case "target removed":
						checkFileStep(t, os.Rename(target, target+".aside"))
					default:
						checkFileStep(t, os.WriteFile(target, []byte("edit"), 0600))
					}
				},
			}
			if move {
				_, err = f.service.ConfirmMove(ctx, f.token, o)
			} else {
				_, err = f.service.ConfirmFile(ctx, confirmedSave(f), o)
			}
			if !opened || !errors.Is(err, ErrPathStale) {
				t.Fatalf("repair read: opened=%v, err=%v", opened, err)
			}
			reopened, err := OpenMaterializer(files, journal, f.repository)
			checkFileStep(t, err)
			service, err := OpenCurrent(ctx, f.repository, f.coordinator, f.service.headStore, WithMaterializer(reopened))
			checkFileStep(t, err)
			if service.Root() != before || !reflect.DeepEqual(docs, service.List()) {
				t.Fatal("failed confirmation changed history")
			}
			if _, err := os.Lstat(missing); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("uncommitted repair survived: %v", err)
			}
			switch scenario {
			case "source returned":
				assertMaterializedContent(t, files, "a.txt", "new")
				assertMaterializedContent(t, files, "z.txt", "same")
			case "target removed":
				assertMaterializedContent(t, files, "z.txt.aside", "same")
				if _, err := os.Lstat(target); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("removed file resurrected: %v", err)
				}
			default:
				assertMaterializedContent(t, files, "z.txt", "edit")
			}
		})
	}
}

// A direct external copy with supplied bytes is also an observation. It
// must not create a missing file or silently follow a renamed source.
func TestConfirmedObservationDirectCopyBindsSourceAndExistingTarget(t *testing.T) {
	ctx := t.Context()
	f, files, _ := raceSetup(t)
	first := raceSaveFormal(t, f, testDocumentOne, "same")
	ingestor, err := NewIngestor(f.service, nil)
	checkFileStep(t, err)
	change := externalMetadata(ExternalChange{
		Token: f.token, Kind: ExternalCopy, SourceDocumentID: testDocumentOne, SourcePath: "a.txt",
		ExpectedEffectiveRevision: &first.RevisionID, NewDocumentID: testDocumentTwo,
		TargetPath: "copy.txt", ContentProvided: true, Content: []byte("same"),
	})
	target := filepath.Join(files, change.TargetPath)
	head := f.service.Root()
	if _, err := ingestor.Ingest(ctx, change); !errors.Is(err, ErrPathStale) {
		t.Fatalf("absent copy target: %v", err)
	}
	if _, err := os.Lstat(target); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("target created: %v", err)
	}
	checkFileStep(t, os.WriteFile(target, change.Content, 0600))
	original := plannedFileInfo(t, target)
	stale := change
	stale.SourcePath = "former.txt"
	if _, err := ingestor.Ingest(ctx, stale); !errors.Is(err, ErrPathStale) {
		t.Fatalf("obsolete source: %v", err)
	}
	stale = change
	stale.ExpectedEffectiveRevision = stringPointer(testDocumentTwo)
	if _, err := ingestor.Ingest(ctx, stale); !errors.Is(err, ErrRevisionConflict) {
		t.Fatalf("obsolete revision: %v", err)
	}
	if f.service.Root() != head {
		t.Fatal("stale copy advanced the head")
	}
	result, err := ingestor.Ingest(ctx, change)
	if err != nil || result.Save == nil || result.Save.Document.DocumentID != testDocumentTwo ||
		!os.SameFile(original, plannedFileInfo(t, target)) {
		t.Fatalf("confirmed copy changed the working file or identity: %v", err)
	}
}
