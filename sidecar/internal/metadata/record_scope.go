package metadata

import (
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"errors"

	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/query"
)

type RecordDocumentScope struct {
	TableID string                    `json:"tableId"`
	Keyword *string                   `json:"keyword"`
	Filters *[]query.FilterExpression `json:"filters"`
}

func decodeRecordValues(raw json.RawMessage, dest any) error {
	// TableQuery uses json.Number. Keep the same literal for a filter value
	// (including in a list) while retaining strict v2 object decoding.
	numbers := jsonv2.UnmarshalFromFunc(func(dec *jsontext.Decoder, v *any) error {
		if dec.PeekKind() != '0' {
			return errors.ErrUnsupported
		}
		value, err := dec.ReadValue()
		if err == nil {
			*v = json.Number(value)
		}
		return err
	})
	return jsonv2.Unmarshal(raw, dest, jsonv2.RejectUnknownMembers(true), jsonv2.WithUnmarshalers(numbers))
}

func (scope RecordDocumentScope) valid() bool {
	return scope.TableID != "" && scope.Keyword != nil && scope.Filters != nil
}

func DecodeRecordScope(raw json.RawMessage) (RecordDocumentScope, error) {
	var scope RecordDocumentScope
	if decodeRecordValues(raw, &scope) != nil || !scope.valid() {
		return RecordDocumentScope{}, filehistory.ErrDocumentQueryInvalid
	}
	return scope, nil
}
