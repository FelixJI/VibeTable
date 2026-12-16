package workspacev2

import (
	"context"
	"errors"

	conflictresolution "github.com/vibetable/vibetable/sidecar/internal/conflict"
	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/metadata"
	"github.com/vibetable/vibetable/sidecar/internal/objectrepo"
)

const missingMaterialRevision = "conflict.material_revision_unavailable"

// Conflict files supply content, not the source history. Never treat an
// appended object, a conflict copy or a matching filename as the original pin.
func (appender *workspaceConflictAppender) validateMaterialChoice(ctx context.Context, changes []conflictresolution.ResolvedChange) ([]string, error) {
	_, err := appender.materialChoicePins(ctx, changes)
	if errors.Is(err, conflictresolution.ErrResolutionInvalid) {
		return []string{missingMaterialRevision}, nil
	}
	return nil, err
}

func (appender *workspaceConflictAppender) materialChoicePins(ctx context.Context, changes []conflictresolution.ResolvedChange) ([]filehistory.ConflictPin, error) {
	deleted := map[string]bool{}
	var chosenID string
	for _, change := range changes {
		if change.DocumentID != "" {
			deleted[change.DocumentID] = change.Chosen.Deleted
		}
		table := change.TableChosen
		if table.ItemID == conflictresolution.MaterialGroupItemID && !table.Deleted && !conflictresolution.EqualTableContent(change.TablePrevious, table) {
			if table.DatabaseObjectID == "" {
				return nil, conflictresolution.ErrCandidateDatabaseInvalid
			}
			chosenID = table.DatabaseObjectID
		}
	}
	if chosenID == "" {
		return nil, nil
	}
	source, err := appender.openConflictCandidateSource(ctx, objectrepo.ObjectID(chosenID))
	if err != nil {
		return nil, err
	}
	defer source.close()
	runtime := appender.owner.runtime
	var pins []filehistory.ConflictPin
	service := metadata.NewContentService(runtime.app, nil, func(ctx context.Context, document string, revision *string, _ bool) error {
		pin := filehistory.ConflictPin{DocumentID: document, RevisionID: *revision}
		if err := runtime.history.ValidateConflictPin(ctx, pin, deleted); err != nil {
			return err
		}
		pins = append(pins, pin)
		return nil
	})
	err = service.ValidateMaterialImport(ctx, source.app)
	var content *metadata.ContentError
	if errors.As(err, &content) && content.Code == "content_model.not_found" {
		return nil, conflictresolution.ErrResolutionInvalid
	}
	return pins, err
}
