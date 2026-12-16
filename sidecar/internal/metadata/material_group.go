package metadata

import (
	"context"
	"errors"
	"fmt"
	"maps"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

// EXISTS counts a group only once even when it pins several revisions of a file.
const materialGroupsByDocument = ` FROM vibetable_material_groups WHERE EXISTS (
	SELECT 1 FROM json_each(payload_json, '$.members') AS member
	WHERE json_extract(member.value, '$.documentId') = {:documentId}
)`

func (service *ContentService) ListMaterialGroupsByDocument(ctx context.Context, request workbench.MaterialGroupByDocumentRequest) (workbench.MaterialGroupByDocumentResult, error) {
	result := workbench.MaterialGroupByDocumentResult{Items: []workbench.MaterialGroupSnapshot{}}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	if !validMaterialGroupPage(request) {
		return result, errors.New("invalid material group page")
	}
	err := service.store.app.RunInTransaction(func(tx core.App) error {
		params := dbx.Params{"documentId": request.DocumentId}
		if err := tx.DB().NewQuery(`SELECT COUNT(*)` + materialGroupsByDocument).WithContext(ctx).Bind(params).Row(&result.Total); err != nil {
			return err
		}
		if request.Offset >= result.Total {
			return ctx.Err()
		}
		params["limit"], params["offset"] = request.Limit, request.Offset
		var rows []struct {
			ID      string `db:"logical_id"`
			Payload string `db:"payload_json"`
		}
		const page = `SELECT logical_id, payload_json` + materialGroupsByDocument + ` ORDER BY logical_id LIMIT {:limit} OFFSET {:offset}`
		if err := tx.DB().NewQuery(page).WithContext(ctx).Bind(params).All(&rows); err != nil {
			return err
		}
		for _, row := range rows {
			payload, revision, err := canonicalPayload([]byte(row.Payload))
			if err != nil {
				return contentError("content_model.storage_invalid", "Stored material group is invalid.")
			}
			snapshot, err := materialGroupSnapshot(Item{LogicalID: row.ID, Payload: payload, Revision: revision})
			if err != nil {
				return err
			}
			result.Items = append(result.Items, snapshot)
		}
		return ctx.Err()
	})
	if err != nil {
		var domain *ContentError
		if errors.As(err, &domain) || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return workbench.MaterialGroupByDocumentResult{}, err
		}
		return workbench.MaterialGroupByDocumentResult{}, contentError("content_model.persistence_failed", "Material groups could not be read.")
	}
	return result, nil
}

func materialGroupSnapshot(item Item) (workbench.MaterialGroupSnapshot, error) {
	value, err := decodeStoredContent("materialGroup.commit", "group", item.Payload)
	request, ok := value.(workbench.MaterialGroupCommitRequest)
	if err != nil || !ok || request.Group.GroupId != item.LogicalID {
		return workbench.MaterialGroupSnapshot{}, contentError("content_model.storage_invalid", "Stored material group is invalid.")
	}
	return workbench.MaterialGroupSnapshot{Group: request.Group, Revision: item.Revision}, nil
}

func (service *ContentService) CommitMaterialGroup(ctx context.Context, request workbench.MaterialGroupCommitRequest) (workbench.MaterialGroupSnapshot, error) {
	group := request.Group
	if !validMaterialGroup(group) {
		return workbench.MaterialGroupSnapshot{}, errors.New("invalid material group")
	}
	receipt, err := service.write(ctx, "materialGroup.commit", request.IdempotencyKey, request, func(tx core.App) (Item, metadataChange, error) {
		current, err := service.current(tx, NamespaceMaterialGroups, group.GroupId)
		if err != nil {
			return Item{}, metadataChange{}, err
		}
		if (current == nil && request.ExpectedRevision != nil) ||
			(current != nil && (request.ExpectedRevision == nil || current.Revision != *request.ExpectedRevision)) {
			return Item{}, metadataChange{}, contentConflict("content_model.edit_conflict")
		}
		var previous workbench.MaterialGroup
		if current != nil {
			snapshot, err := materialGroupSnapshot(*current)
			if err != nil {
				return Item{}, metadataChange{}, err
			}
			previous = snapshot.Group
		}
		if err := service.validateMaterialTargets(ctx, group, previous); err != nil {
			return Item{}, metadataChange{}, err
		}
		return service.replace(tx, NamespaceMaterialGroups, group.GroupId, group, optionalRevision(request.ExpectedRevision), "content_model.edit_conflict")
	})
	if err != nil && err != writecoordinator.ErrBusinessReplay {
		return workbench.MaterialGroupSnapshot{}, err
	}
	snapshot, projectionErr := materialGroupSnapshot(receipt.Item)
	if projectionErr != nil {
		return workbench.MaterialGroupSnapshot{}, projectionErr
	}
	return snapshot, err
}

// ValidateMaterialImport applies the same pin and confirmation rules as an
// ordinary edit, without writing the candidate or dropping existing broken pins.
func (service *ContentService) ValidateMaterialImport(ctx context.Context, candidate, previous core.App) error {
	items, err := New(candidate).List(ctx, NamespaceMaterialGroups)
	if err != nil {
		return err
	}
	for _, item := range items {
		chosen, err := materialGroupSnapshot(item)
		if err != nil {
			return err
		}
		var prior workbench.MaterialGroup
		if previous != nil {
			current, err := service.current(previous, NamespaceMaterialGroups, item.LogicalID)
			if err != nil {
				return err
			}
			if current != nil {
				existing, err := materialGroupSnapshot(*current)
				if err != nil {
					return err
				}
				prior = existing.Group
			}
		}
		if err := service.validateMaterialTargets(ctx, chosen.Group, prior); err != nil {
			return err
		}
	}
	return nil
}

type confirmationRole struct {
	representative bool
	signed         bool
}

func confirmationPins(group workbench.MaterialGroup) map[[2]string]confirmationRole {
	pins := make(map[[2]string]confirmationRole)
	for _, member := range group.Members {
		if member.Representative || member.Purpose == "signed" {
			pins[materialPin(member)] = confirmationRole{member.Representative, member.Purpose == "signed"}
		}
	}
	return pins
}

func (service *ContentService) validateMaterialTargets(ctx context.Context, group, previous workbench.MaterialGroup) error {
	// Only the CAS-checked snapshot establishes a pin, never the caller's flags.
	bound := make(map[[2]string]workbench.MaterialMember, len(previous.Members))
	for _, member := range previous.Members {
		bound[materialPin(member)] = member
	}
	// An existing pin can be retained when unavailable, but a new confirmation
	// must cover readable evidence on both sides in this write transaction.
	recheck := group.PairConfirmed && !maps.Equal(confirmationPins(previous), confirmationPins(group))
	for i, member := range group.Members {
		prior, unchanged := bound[materialPin(member)]
		promoted := member.Representative && !prior.Representative
		newlySigned := member.Purpose == "signed" && prior.Purpose != "signed"
		confirming := recheck && (member.Representative || member.Purpose == "signed")
		if unchanged && !promoted && !newlySigned && !confirming {
			continue // Missing pins may be retained or removed, but not promoted.
		}
		if service.validateDocument == nil {
			return contentError("content_model.persistence_failed", "Document validation is unavailable.")
		}
		err := service.validateDocument(ctx, member.DocumentId, &member.RevisionId, unchanged)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return err
		}
		if err != nil {
			return contentError("content_model.not_found", "Material revision is unavailable in this workspace.", fmt.Sprintf("group.members[%d]", i))
		}
	}
	return ctx.Err()
}

func (service *ContentService) DeleteMaterialGroup(ctx context.Context, request workbench.MaterialGroupDeleteRequest) (workbench.MaterialGroupDeleteResult, error) {
	if !contentDocumentID.MatchString(request.GroupId) || request.ExpectedRevision == "" {
		return workbench.MaterialGroupDeleteResult{}, errors.New("invalid material group deletion")
	}
	err := service.remove(ctx, "materialGroup.delete", NamespaceMaterialGroups, request.GroupId, request.ExpectedRevision, request.IdempotencyKey, request)
	return workbench.MaterialGroupDeleteResult{GroupId: request.GroupId}, err
}
