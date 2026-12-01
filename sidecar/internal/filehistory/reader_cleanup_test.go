package filehistory

import (
	"context"
	"errors"
	"io"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/objectrepo"
)

type diffReaderRepository struct {
	objectrepo.Repository
	failed      objectrepo.ObjectID
	outstanding int
}

func (r *diffReaderRepository) Open(ctx context.Context, id objectrepo.ObjectID) (io.ReadCloser, error) {
	if id == r.failed {
		return nil, objectrepo.ErrNotFound
	}
	stream, err := r.Repository.Open(ctx, id)
	if err != nil {
		return nil, err
	}
	r.outstanding++
	return &countedHistoryStream{ReadCloser: stream, repo: r}, nil
}

type countedHistoryStream struct {
	io.ReadCloser
	repo *diffReaderRepository
}

func (s *countedHistoryStream) Close() error { s.repo.outstanding--; return s.ReadCloser.Close() }

func TestHistoryReadersReleaseFirstStreamWhenEffectiveObjectIsUnavailable(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := t.Context()
	first, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "notes.txt", Kind: RevisionFormal, Content: []byte("before")})
	if err != nil {
		t.Fatal(err)
	}
	latest, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, ParentRevisionID: first.Revision.RevisionID, Kind: RevisionFormal, Content: []byte("after")})
	if err != nil {
		t.Fatal(err)
	}
	repo := &diffReaderRepository{Repository: f.repository}
	service, err := Open(ctx, repo, f.coordinator, latest.Root)
	if err != nil {
		t.Fatal(err)
	}
	for _, missing := range []objectrepo.ObjectID{first.Revision.ObjectID, latest.Revision.ObjectID} {
		repo.failed = missing
		pair, err := service.OpenDiffPair(ctx, testDocumentOne, first.Revision.RevisionID, latest.Revision.RevisionID)
		if !errors.Is(err, objectrepo.ErrNotFound) || repo.outstanding != 0 || pair.HistoricalContent != nil || pair.EffectiveContent != nil {
			t.Fatalf("partial diff for %s: %#v; streams=%d; err=%v", missing, pair, repo.outstanding, err)
		}
	}
	if _, stream, err := service.OpenRevision(ctx, testDocumentOne, latest.Revision.RevisionID); !errors.Is(err, objectrepo.ErrNotFound) || stream != nil {
		t.Fatalf("unavailable revision: %v", err)
	}
	if _, _, err := service.OpenRevision(ctx, testDocumentOne, testClaimID); !errors.Is(err, ErrRevisionNotFound) {
		t.Fatalf("unknown revision: %v", err)
	}
	if _, err := service.OpenDiffPair(ctx, testDocumentTwo, first.Revision.RevisionID, latest.Revision.RevisionID); !errors.Is(err, ErrDocumentNotFound) {
		t.Fatalf("unknown document: %v", err)
	}
	if _, err := service.OpenDiffPair(ctx, testDocumentOne, testClaimID, latest.Revision.RevisionID); !errors.Is(err, ErrRevisionNotFound) {
		t.Fatalf("unknown diff target: %v", err)
	}
	repo.failed = ""
	pair, err := service.OpenDiffPair(ctx, testDocumentOne, first.Revision.RevisionID, latest.Revision.RevisionID)
	if err != nil || repo.outstanding != 2 {
		t.Fatalf("repaired pair: streams=%d err=%v", repo.outstanding, err)
	}
	if err := pair.Close(); err != nil || repo.outstanding != 0 {
		t.Fatalf("close pair: streams=%d err=%v", repo.outstanding, err)
	}
}
