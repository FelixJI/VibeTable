package workspacev2

import (
	"context"
	"errors"

	conflictresolution "github.com/vibetable/vibetable/sidecar/internal/conflict"
	"github.com/vibetable/vibetable/sidecar/internal/metadata"
	"github.com/vibetable/vibetable/sidecar/internal/objectrepo"
)

const missingMaterialRevision = "conflict.material_revision_unavailable"

// Conflict files supply content, not the source history. Never treat an
// appended object, a conflict copy or a matching filename as the original pin.
func (appender *workspaceConflictAppender) validateMaterialChoice(ctx context.Context, changes []conflictresolution.ResolvedChange) ([]string, error) {
	deleted := map[string]bool{}
	var chosenID string
	for _, change := range changes {
		if change.DocumentID != "" && change.Chosen.Deleted {
			deleted[change.DocumentID] = true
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
	service := metadata.NewContentService(runtime.app, nil, func(ctx context.Context, document string, revision *string, _ bool) error {
		if deleted[document] {
			return errors.New(missingMaterialRevision)
		}
		// These pins were admitted before a possible rename in their source.
		return runtime.ValidateDocumentLink(ctx, document, revision, true)
	})
	err = service.ValidateMaterialImport(ctx, source.app)
	var content *metadata.ContentError
	if errors.As(err, &content) && content.Code == "content_model.not_found" {
		return []string{missingMaterialRevision}, nil
	}
	return nil, err
}
