package importvalue

import (
	"context"
	"fmt"

	"github.com/vibetable/vibetable/sidecar/internal/fieldchange"
	"github.com/vibetable/vibetable/sidecar/internal/fieldvalue"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
)

const Contract = "vibetable.import-preview.v1"

// Upsert request modes. An absent Mode keeps every row on its explicit
// Row.Mode (insert by default); ModeUpsert derives the mode of every row from
// the UpsertKey lookup so preview matches what apply would do.
const (
	ModeCreateOnly = "create_only"
	ModeUpsert     = "upsert"
)

type Request struct {
	Contract       string `json:"contract"`
	TableID        string `json:"tableId"`
	SchemaRevision string `json:"schemaRevision"`
	Rows           []Row  `json:"rows"`
	Mode           string `json:"mode,omitempty"`
	UpsertKey      string `json:"upsertKey,omitempty"`
}

type Row struct {
	Values map[string]any       `json:"values"`
	Mode   fieldvalue.WriteMode `json:"mode,omitempty"`
}

type Result struct {
	Contract string      `json:"contract"`
	Rows     []ResultRow `json:"rows"`
}

type ResultRow struct {
	Values      map[string]any `json:"values"`
	Diagnostics []Diagnostic   `json:"diagnostics"`
}

type Diagnostic struct {
	Field   string `json:"field"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

type Service struct {
	catalog *fieldchange.Catalog
	kernel  *fieldvalue.Kernel
	matcher func(context.Context, string, string, any) (int, error)
}

func New(catalog *fieldchange.Catalog) *Service {
	return &Service{catalog: catalog, kernel: fieldvalue.New()}
}

func (service *Service) Preview(
	ctx context.Context,
	request Request,
) (Result, error) {
	if request.Contract != Contract || request.TableID == "" ||
		request.SchemaRevision == "" || request.Rows == nil {
		return Result{}, fmt.Errorf("invalid import preview request")
	}
	revisions, err := service.catalog.Revisions(ctx, request.TableID)
	if err != nil {
		return Result{}, err
	}
	if revisions.Schema != request.SchemaRevision {
		return Result{}, fmt.Errorf(
			"schema revision changed: expected %s, actual %s",
			request.SchemaRevision, revisions.Schema,
		)
	}
	fields, err := service.catalog.Fields(ctx, request.TableID, false)
	if err != nil {
		return Result{}, err
	}
	byReference := make(map[string]v2.FieldDefinition, len(fields))
	for _, definition := range fields {
		byReference[definition.Identity.FieldID] = definition
		byReference[definition.Identity.PhysicalName] = definition
	}
	upsertKey, upsert, err := service.upsertKey(request, byReference)
	if err != nil {
		return Result{}, err
	}
	result := Result{Contract: Contract, Rows: make([]ResultRow, len(request.Rows))}
	for rowIndex, row := range request.Rows {
		mode := row.Mode
		if mode == "" {
			mode = fieldvalue.Insert
		}
		if mode != fieldvalue.Insert && mode != fieldvalue.Update {
			return Result{}, fmt.Errorf("invalid import preview row mode")
		}
		normalized := ResultRow{
			Values: map[string]any{}, Diagnostics: []Diagnostic{},
		}
		if upsert {
			var diagnostic *Diagnostic
			if mode, diagnostic, err = service.matchUpsertRow(
				ctx, request.TableID, upsertKey, request.UpsertKey, row,
			); err != nil {
				return Result{}, err
			}
			if diagnostic != nil {
				normalized.Diagnostics = append(normalized.Diagnostics, *diagnostic)
			}
		}
		supplied := map[string]struct{}{}
		for reference, raw := range row.Values {
			definition, exists := byReference[reference]
			if !exists {
				normalized.Diagnostics = append(normalized.Diagnostics, Diagnostic{
					Field: reference, Code: "field.value.unknown",
					Message: "field is not part of the active product schema",
				})
				continue
			}
			supplied[definition.Identity.FieldID] = struct{}{}
			write, normalizeErr := normalizeImportedCell(
				ctx, service.kernel, definition, raw, mode,
			)
			if normalizeErr != nil {
				normalized.Diagnostics = append(normalized.Diagnostics, Diagnostic{
					Field: reference, Code: "field.value.invalid",
					Message: normalizeErr.Error(),
				})
				continue
			}
			if write.Write {
				normalized.Values[reference] = write.ProductValue
			}
		}
		if mode == fieldvalue.Insert {
			for _, definition := range fields {
				if !definition.Value.Required || definition.Value.Default.Enabled {
					continue
				}
				if _, exists := supplied[definition.Identity.FieldID]; exists {
					continue
				}
				normalized.Diagnostics = append(normalized.Diagnostics, Diagnostic{
					Field:   definition.Identity.FieldID,
					Code:    "field.value.required",
					Message: "required field is not supplied",
				})
			}
		}
		result.Rows[rowIndex] = normalized
	}
	return result, nil
}

// upsertKey validates an upsert request once and returns the resolved key
// definition. Create-only previews (and callers that only set explicit
// per-row modes) never look rows up.
func (service *Service) upsertKey(
	request Request,
	byReference map[string]v2.FieldDefinition,
) (v2.FieldDefinition, bool, error) {
	switch request.Mode {
	case "", ModeCreateOnly:
		return v2.FieldDefinition{}, false, nil
	case ModeUpsert:
	default:
		return v2.FieldDefinition{}, false, fmt.Errorf("invalid import preview mode")
	}
	key, exists := byReference[request.UpsertKey]
	if request.UpsertKey == "" || !exists || service.matcher == nil {
		return v2.FieldDefinition{}, false, fmt.Errorf("invalid import preview upsert request")
	}
	return key, true, nil
}

// Match the normalized key: apply uses the value stored in the plan, not the raw cell.
func (service *Service) matchUpsertRow(
	ctx context.Context,
	tableID string,
	key v2.FieldDefinition,
	reference string,
	row Row,
) (fieldvalue.WriteMode, *Diagnostic, error) {
	missing := func(message string) (fieldvalue.WriteMode, *Diagnostic, error) {
		return fieldvalue.Insert, &Diagnostic{
			Field: reference, Code: "import_upsert_key_missing", Message: message,
		}, nil
	}
	raw, present := row.Values[reference]
	if !present || raw == nil {
		return missing("upsert key is missing; the row cannot be matched")
	}
	write, err := normalizeImportedCell(ctx, service.kernel, key, raw)
	if err != nil {
		return fieldvalue.Insert, nil, nil
	}
	if !write.Write || !write.Present {
		return missing("upsert key is empty; the row cannot be matched")
	}
	matches, err := service.matcher(ctx, tableID, key.Identity.PhysicalName, write.ProductValue)
	if err != nil {
		return fieldvalue.Insert, nil, err
	}
	switch {
	case matches == 1:
		return fieldvalue.Update, nil, nil
	case matches > 1:
		return fieldvalue.Update, &Diagnostic{
			Field: reference, Code: "import_upsert_key_not_unique",
			Message: "upsert key matches more than one record",
		}, nil
	}
	return fieldvalue.Insert, nil, nil
}

func normalizeImportedCell(
	ctx context.Context,
	kernel *fieldvalue.Kernel,
	definition v2.FieldDefinition,
	raw any,
	modes ...fieldvalue.WriteMode,
) (fieldvalue.Result, error) {
	mode := fieldvalue.Insert
	if len(modes) > 0 {
		mode = modes[0]
	}
	input, err := kernel.NormalizeRawInput(ctx, definition, raw)
	if err != nil {
		return fieldvalue.Result{}, err
	}
	return kernel.NormalizeWrite(ctx, definition, mode, input)
}
