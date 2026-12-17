package metadata

import (
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"errors"
	"strings"
	"unicode/utf8"

	"github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
)

func decodeMaterialGroupParams(method string, raw json.RawMessage, fields map[string]json.RawMessage) (any, error) {
	invalid := errors.New("invalid material group parameters")
	if len(fields) != 3 {
		return nil, invalid
	}
	strict := jsonv2.RejectUnknownMembers(true)
	switch method {
	case "materialGroup.listByDocument":
		var request workbench.MaterialGroupByDocumentRequest
		if jsonv2.Unmarshal(raw, &request, strict) != nil || jsontext.Value(fields["offset"]).Kind() != jsontext.KindNumber || !validMaterialGroupPage(request) {
			return nil, invalid
		}
		return request, nil
	case "materialGroup.commit":
		var request workbench.MaterialGroupCommitRequest
		if jsonv2.Unmarshal(raw, &request, strict) != nil || request.IdempotencyKey == "" || !validMaterialGroup(request.Group) {
			return nil, invalid
		}
		// The generated bool fields alone cannot distinguish false from null or omission.
		var flags struct {
			PairConfirmed *bool `json:"pairConfirmed"`
			Members       []struct {
				Representative *bool `json:"representative"`
			} `json:"members"`
		}
		if json.Unmarshal(fields["group"], &flags) != nil || flags.PairConfirmed == nil {
			return nil, invalid
		}
		for _, member := range flags.Members {
			if member.Representative == nil {
				return nil, invalid
			}
		}
		return request, nil
	case "materialGroup.delete":
		var request workbench.MaterialGroupDeleteRequest
		if jsonv2.Unmarshal(raw, &request, strict) != nil || !contentDocumentID.MatchString(request.GroupId) || request.ExpectedRevision == "" || request.IdempotencyKey == "" {
			return nil, invalid
		}
		return request, nil
	}
	return nil, invalid
}

func validMaterialGroupPage(request workbench.MaterialGroupByDocumentRequest) bool {
	return contentDocumentID.MatchString(request.DocumentId) && request.Offset >= 0 && request.Offset <= maxDocumentLinkOffset &&
		request.Limit >= 1 && request.Limit <= 100
}

func materialPin(member workbench.MaterialMember) [2]string {
	return [2]string{member.DocumentId, member.RevisionId}
}

func validMaterialGroup(group workbench.MaterialGroup) bool {
	if group.ContractVersion != "1.0" || !contentDocumentID.MatchString(group.GroupId) ||
		strings.TrimSpace(group.Title) == "" || utf8.RuneCountInString(group.Title) > 120 ||
		len(group.Members) < 1 || len(group.Members) > 32 {
		return false
	}
	seen := make(map[[2]string]bool, len(group.Members))
	var representative, separateSignature bool
	for _, member := range group.Members {
		if !contentDocumentID.MatchString(member.DocumentId) || !contentDocumentID.MatchString(member.RevisionId) || seen[materialPin(member)] {
			return false
		}
		seen[materialPin(member)] = true
		switch member.Purpose {
		case "draft", "publication", "supporting":
		case "signed":
			if !member.Representative {
				separateSignature = true
			}
		default:
			return false
		}
		if member.Representative {
			if representative {
				return false
			}
			representative = true
		}
	}
	return group.PairConfirmed == (representative && separateSignature)
}
