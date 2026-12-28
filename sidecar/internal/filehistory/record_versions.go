package filehistory

import "context"

// RevisionPin identifies a particular use of a document, regardless of whether
// it or its revision is still available.
type RevisionPin struct {
	DocumentID string
	RevisionID string
}

// PinVersion is only the information needed to label a revision. It grants no
// access to the stored content.
type PinVersion struct {
	RevisionID      string       `json:"revisionId"`
	Kind            RevisionKind `json:"kind"`
	RevisionOrdinal uint64       `json:"revisionOrdinal"`
	LocalSequence   *uint64      `json:"localSequence"`
	FormalVersion   *uint64      `json:"formalVersion"`
}

type PinComparison struct {
	RelativePath *string     `json:"relativePath"`
	Pinned       *PinVersion `json:"pinned"`
	Effective    *PinVersion `json:"effective"`
}

func pinVersion(document Document, id string) *PinVersion {
	revision := cloneRevision(revisionByID(document, id))
	if revision == nil {
		return nil
	}
	return &PinVersion{
		RevisionID: revision.RevisionID, Kind: revision.Kind,
		RevisionOrdinal: revision.RevisionOrdinal, LocalSequence: revision.LocalSequence,
		FormalVersion: revision.FormalVersion,
	}
}

// ComparePins lets the record query filter and page against the effective IDs
// without nesting its transaction under the history lock. Read labels for just
// that page, only if the same history was current throughout the query.
func (s *Service) ComparePins(ctx context.Context, selectPage func(map[string]string) ([]RevisionPin, error)) ([]PinComparison, uint64, error) {
	if err := ctx.Err(); err != nil {
		return nil, 0, err
	}
	s.mu.RLock()
	before := s.headMutationRevision
	active := make(map[string]string, len(s.documents))
	for id, doc := range s.documents {
		if doc.Status == DocumentActive {
			active[id] = doc.EffectiveRevisionID
		}
	}
	s.mu.RUnlock()
	pins, err := selectPage(active)
	if err != nil {
		return nil, 0, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if err := ctx.Err(); err != nil {
		return nil, 0, err
	}
	if before != s.headMutationRevision {
		return nil, 0, ErrDocumentCursorStale
	}
	result := make([]PinComparison, len(pins))
	for i, pin := range pins {
		doc, ok := s.documents[pin.DocumentID]
		if !ok || doc.Status != DocumentActive {
			continue
		}
		result[i] = PinComparison{
			RelativePath: stringPointer(doc.RelativePath),
			Pinned:       pinVersion(doc, pin.RevisionID),
			Effective:    pinVersion(doc, doc.EffectiveRevisionID),
		}
	}
	return result, before, nil
}
