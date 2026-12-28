package metadata

import (
	"encoding/json"
	"errors"
	"strings"
)

const (
	maxMatchRecords = 500
	maxMatchPicks   = 100
)

type DocumentMatchRequest struct {
	RecordScope   RecordDocumentScope `json:"recordScope"`
	FieldID       string              `json:"fieldId"`
	RecordVersion string              `json:"recordVersion"`
}

type DocumentMatchPick struct {
	RecordID   string `json:"recordId"`
	DocumentID string `json:"documentId"`
	RevisionID string `json:"revisionId"`
}

type ApplyDocumentMatchesRequest struct {
	Preview        DocumentMatchRequest `json:"preview"`
	FileVersion    string               `json:"fileVersion"`
	Role           string               `json:"role"`
	VersionMode    string               `json:"versionMode"`
	Items          []DocumentMatchPick  `json:"items"`
	IdempotencyKey string               `json:"idempotencyKey"`
}

func (r DocumentMatchRequest) valid() bool {
	return r.RecordScope.valid() && strings.TrimSpace(r.FieldID) != "" && r.RecordVersion != ""
}

func (r ApplyDocumentMatchesRequest) valid() bool {
	if !r.Preview.valid() || r.FileVersion == "" || !validLinkRole(r.Role) ||
		(r.VersionMode != "pinned" && r.VersionMode != "follow") ||
		len(r.Items) == 0 || len(r.Items) > maxMatchPicks || validateIdempotencyKey(r.IdempotencyKey) != nil {
		return false
	}
	seen := make(map[string]bool, len(r.Items))
	for _, item := range r.Items {
		if item.RecordID == "" || seen[item.RecordID] || !contentDocumentID.MatchString(item.DocumentID) || !contentDocumentID.MatchString(item.RevisionID) {
			return false
		}
		seen[item.RecordID] = true
	}
	return true
}

func decodeDocumentMatches(method string, raw json.RawMessage) (any, error) {
	if method == "recordDocumentLink.previewMatches" {
		var request DocumentMatchRequest
		if decodeRecordValues(raw, &request) == nil && request.valid() {
			return request, nil
		}
	} else {
		var request ApplyDocumentMatchesRequest
		if decodeRecordValues(raw, &request) == nil && request.valid() {
			return request, nil
		}
	}
	return nil, errors.New("invalid document matching request")
}
