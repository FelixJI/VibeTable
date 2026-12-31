package metadata

import (
	"path"
	"strings"

	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
)

type matchRecord struct {
	recordID, key string
	linked        bool
}

type DocumentMatchFile struct {
	DocumentID      string  `json:"documentId"`
	RevisionID      string  `json:"revisionId"`
	RelativePath    string  `json:"relativePath"`
	RevisionOrdinal uint64  `json:"revisionOrdinal"`
	LocalSequence   *uint64 `json:"localSequence"`
	FormalVersion   *uint64 `json:"formalVersion"`
	Pinnable        bool    `json:"pinnable"`
}

type DocumentMatchItem struct {
	RecordID     string             `json:"recordId"`
	Key          string             `json:"key"`
	State        string             `json:"state"`
	Document     *DocumentMatchFile `json:"document,omitempty"`
	FileCount    int                `json:"fileCount,omitempty"`
	ExamplePaths []string           `json:"examplePaths,omitempty"`
}

// Count all rows in the predicate, including ones with existing links. A
// linked namesake must not silently make the remaining row look unique.
func matchDocumentNames(records []matchRecord, files []filehistory.FileDocumentSummary) ([]DocumentMatchItem, int) {
	counts := make(map[string]int)
	for _, r := range records {
		counts[r.key]++
	}
	active := 0
	byName := make(map[string][]filehistory.FileDocumentSummary)
	for _, file := range files {
		key := file.DisplayName
		if ext := path.Ext(key); ext != key {
			key = strings.TrimSuffix(key, ext)
		}
		if file.Status == filehistory.DocumentActive {
			active++
			if counts[key] > 0 {
				byName[key] = append(byName[key], file)
			}
		} else if _, seen := byName[key]; !seen && counts[key] > 0 {
			byName[key] = nil
		}
	}
	items := make([]DocumentMatchItem, len(records))
	for i, r := range records {
		item := DocumentMatchItem{RecordID: r.recordID, Key: r.key}
		candidates, known := byName[r.key]
		switch {
		case r.linked:
			item.State = "linked"
		case strings.TrimSpace(r.key) == "":
			item.State = "blank"
		case counts[r.key] != 1:
			item.State = "duplicateKey"
		case !known:
			item.State = "missing"
		case len(candidates) == 0:
			item.State = "unavailable"
		case len(candidates) > 1:
			item.State = "multipleFiles"
			item.FileCount = len(candidates)
			item.ExamplePaths = []string{candidates[0].RelativePath, candidates[1].RelativePath}
		default:
			c := candidates[0]
			item.State = "ready"
			item.Document = &DocumentMatchFile{
				DocumentID: c.DocumentID, RevisionID: c.EffectiveRevisionID,
				RelativePath: c.RelativePath, RevisionOrdinal: c.RevisionOrdinal, Pinnable: c.CanPinRevision(),
				LocalSequence: c.LocalSequence, FormalVersion: c.FormalVersion,
			}
		}
		items[i] = item
	}
	return items, active
}
