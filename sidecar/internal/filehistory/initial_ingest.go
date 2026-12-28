package filehistory

import (
	"context"

	"github.com/vibetable/vibetable/sidecar/internal/objectrepo"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

func (watcher *Watcher) ingestOne(ctx context.Context, change ExternalChange, previousID string) {
	result, err := watcher.ingestor.ingest(ctx, change, observeFile)
	if err != nil {
		watcher.emit(WatchEvent{Path: change.TargetPath, Err: err})
		return
	}
	if result.Confirmation != nil || (result.Save != nil && !result.Save.NoOp) ||
		(result.Mutation != nil && !result.Mutation.NoOp) {
		watcher.emitObservation(change, previousID, result.Confirmation)
	}
}

func (watcher *Watcher) emitObservation(change ExternalChange, previousID string, confirmation *IdentityConfirmation) {
	event := WatchEvent{
		Path: change.TargetPath, PreviousChangeID: previousID,
		Confirmation: confirmation, Mutated: confirmation == nil,
	}
	if confirmation != nil {
		event.ObservedContentHash = contentHash(change.Content)
		event.ObservedSize = int64(len(change.Content))
	}
	watcher.emit(event)
}

// Only untracked stable saves using the built-in resolver reach this batch.
// A tracked edit must still use the version captured before reading the file.
func (watcher *Watcher) ingestScanGroup(ctx context.Context, changes []ExternalChange, pending map[string]string) error {
	if len(changes) == 0 {
		return nil
	}
	results, err := watcher.ingestor.service.saveNewObservations(ctx, changes)
	if err != nil {
		return err
	}
	// A callback may publish a repair. Deliver only after the whole group is
	// durable and both the coordinator and the history lock are released.
	for i, change := range changes {
		if results[i].rejected != nil {
			watcher.emit(WatchEvent{Path: change.TargetPath, Err: results[i].rejected})
			continue
		}
		watcher.emitObservation(change, pending[change.TargetPath], results[i].confirmation)
	}
	return nil
}

type initialObservation struct {
	confirmation *IdentityConfirmation
	rejected     error
}

func (s *Service) saveNewObservations(ctx context.Context, changes []ExternalChange) ([]initialObservation, error) {
	token := changes[0].Token
	provisional := s.isProvisionalClaim(token.ClaimID)
	results := make([]initialObservation, len(changes))
	unsafe := make(map[string]error)
	stage := func(next map[string]Document, intent writecoordinator.WriteIntent) ([]objectrepo.ObjectInput, error) {
		documents := sortedDocuments(next)
		objects := make([]objectrepo.ObjectInput, 0, len(changes))
		for i, change := range changes {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			results[i] = initialObservation{rejected: unsafe[change.DocumentID]}
			if results[i].rejected != nil {
				continue
			}
			// Resolve against the current head and every earlier accepted
			// document in scan order. An equal-content copy stays pending.
			resolution, err := (ConservativeIdentityResolver{}).Resolve(ctx, change, documents)
			if err != nil {
				return nil, err
			}
			if resolution.RequiresConfirmation {
				results[i].confirmation = resolution.confirmation()
				continue
			}
			if !resolution.NewDocument || resolution.DocumentID != change.DocumentID {
				return nil, ErrPathConflict
			}
			request := change.saveRequest(change.DocumentID, nil)
			request.CreateOnly = true
			if err := validateSaveRequest(request); err != nil {
				return nil, err
			}
			result, err := s.stageSave(next, request, provisional, intent)
			if err != nil {
				return nil, err
			}
			// A full history or an explicit folder occupying this path only
			// rejects this observation. Keep previously accepted documents
			// and never offer a rejected file as a candidate for later ones.
			candidate := append(documents, result.Document)
			if err := validateRootResourceLimits(rootPayload{Documents: candidate, Folders: s.folders}); err != nil {
				if err != ErrResourceLimit && err != ErrPathConflict {
					return nil, err
				}
				delete(next, change.DocumentID)
				results[i].rejected = err
				continue
			}
			documents = candidate
			objects = append(objects, objectrepo.ObjectInput{Name: change.DocumentID, Content: change.Content})
		}
		if len(objects) == 0 {
			return nil, errNoOp
		}
		return objects, nil
	}
	for {
		_, err := s.publishSaves(ctx, token, publicationFiles{mode: observeFile}, stage)
		if err == nil || err == errNoOp {
			return results, nil
		}
		// Only an unwrapped working-path rejection proves the coordinator
		// aborted cleanly. A joined persistence error must stop the scan.
		paths, ok := err.(*observedPathFailures)
		if !ok {
			return nil, err
		}
		// The next group is strictly smaller. Resolve it from scratch: a
		// copy may now be the first valid observation of its content.
		before := len(unsafe)
		for id, cause := range paths.byDocument {
			unsafe[id] = cause
		}
		if len(unsafe) == before {
			return nil, err
		}
	}
}
