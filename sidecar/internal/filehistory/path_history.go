package filehistory

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"maps"
	"sort"
	"strings"
	"time"

	"github.com/vibetable/vibetable/sidecar/internal/auditledger"
	"github.com/vibetable/vibetable/sidecar/internal/objectrepo"
)

// A former path is evidence, never an opening handle. Only current, active
// documents are returned. A caller must resolve the ID again for navigation.
type PathHistoryRequest struct {
	DocumentID string `json:"documentId"`
	Keyword    string `json:"keyword"`
	Cursor     string `json:"cursor"`
}
type PathChange struct {
	DocumentID          string    `json:"documentId"`
	EffectiveRevisionID string    `json:"effectiveRevisionId"`
	CurrentPath         string    `json:"currentPath"`
	PreviousPath        string    `json:"previousPath"`
	NextPath            string    `json:"nextPath"`
	ChangeKind          string    `json:"changeKind"`
	ChangedAt           time.Time `json:"changedAt"`
}

type PathHistoryResult struct {
	Items      []PathChange `json:"items"`
	NextCursor string       `json:"nextCursor"`
	Incomplete bool         `json:"incomplete"`
}

type pathHistoryCursor struct {
	Root       objectrepo.ManifestID
	Revision   uint64
	DocumentID string
	Keyword    string
	At         uint64
	AtRoot     objectrepo.ManifestID
	// An explicit empty string resumes at a whole publication, never within a batch.
	LastID      *string
	BatchOffset int
}

func (c pathHistoryCursor) validBoundary() bool {
	if c.LastID == nil || c.BatchOffset < 0 {
		return false
	}
	if c.BatchOffset == 0 {
		return c.At > 0 && *c.LastID == ""
	}
	// A page may contain the end of a newer publication. Only the
	// newest publication is certain to start at the top of a page.
	return validUUID(*c.LastID) && (c.At > 0 || c.BatchOffset%pathHistoryPageSize == 0)
}

const (
	pathHistoryPageSize  = 50
	pathHistoryReadLimit = 32
)

type pathState struct {
	path     string
	status   DocumentStatus
	topology uint64
}

type currentLocation struct {
	pathState
	effective string
}

type pathPublication struct {
	root            objectrepo.ManifestID
	at              time.Time
	snapshotRestore bool
}

// PathHistory follows the chain of committed file heads, not a listing of
// objects. Failed publications can leave a perfectly readable orphan root.
func (service *Service) PathHistory(ctx context.Context, req PathHistoryRequest) (PathHistoryResult, error) {
	if err := ctx.Err(); err != nil {
		return PathHistoryResult{}, err
	}
	target := req.DocumentID
	needle := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(req.Keyword), "\\", "/"))
	if (target == "") == (needle == "") || target != "" && !validUUID(target) || len(needle) > 4096 || len(req.Cursor) > 65536 {
		return PathHistoryResult{}, ErrDocumentQueryInvalid
	}
	service.mu.RLock()
	root, revision := service.root, service.headRevision
	locations := make(map[string]currentLocation)
	for id, doc := range service.documents {
		if (target == "" || id == target) && doc.Status == DocumentActive {
			locations[id] = currentLocation{pathState{doc.RelativePath, doc.Status, doc.TopologyRevision}, doc.EffectiveRevisionID}
		}
	}
	service.mu.RUnlock()
	cursor := pathHistoryCursor{Root: root, Revision: revision, Keyword: needle, DocumentID: target, AtRoot: root, LastID: new(string)}
	if req.Cursor != "" {
		data, err := base64.RawURLEncoding.DecodeString(req.Cursor)
		var after pathHistoryCursor
		if err != nil || decodeStrict(data, &after) != nil || after.Keyword != needle || after.DocumentID != target ||
			after.AtRoot == "" || after.At >= after.Revision || after.At == 0 && after.AtRoot != after.Root ||
			!after.validBoundary() {
			return PathHistoryResult{}, ErrDocumentQueryInvalid
		}
		if after.Root != root || after.Revision != revision {
			return PathHistoryResult{}, ErrDocumentCursorStale
		}
		cursor = after
	}
	if target != "" && len(locations) == 0 {
		return PathHistoryResult{}, ErrDocumentNotFound
	}
	result := PathHistoryResult{Items: []PathChange{}}
	states := map[string]pathState{}
	for id, d := range locations {
		if d.topology > 1 {
			states[id] = d.pathState
		}
	}
	if len(states) == 0 && *cursor.LastID != "" {
		return PathHistoryResult{}, ErrDocumentQueryInvalid
	}
	if len(states) > 0 {
		chain, err := service.pathPublications(ctx, cursor.AtRoot, revision-cursor.At)
		if err != nil {
			return PathHistoryResult{}, err
		}
		if len(chain) == 0 {
			result.Incomplete = true
		} else {
			reader := pathHistoryReader{service: service, chain: chain, current: locations, cursor: cursor}
			if err := reader.read(ctx, states, &result); err != nil {
				return PathHistoryResult{}, err
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return PathHistoryResult{}, err
	}
	if r, n := service.Head(); r != root || n != revision {
		return PathHistoryResult{}, ErrDocumentCursorStale
	}
	return result, nil
}

// A replicated prefix, interrupted audit publication or compacted local store
// can end the available history. Retain only the suffix anchored at this head.
func (service *Service) pathPublications(ctx context.Context, root objectrepo.ManifestID, revision uint64) ([]pathPublication, error) {
	if service.auditLedger == nil {
		return nil, nil
	}
	workspace := service.coordinatorWorkspaceID()
	epoch := service.headAuditSource(workspace)
	records, err := service.auditLedger.VerifiedSourceWindow(ctx, epoch, revision)
	if err != nil {
		return nil, err
	}
	var chain []pathPublication
	for _, record := range records {
		e := record.Envelope
		if root == "" {
			break
		}
		var head struct {
			Type      string                `json:"type"`
			Workspace string                `json:"workspaceId"`
			Previous  objectrepo.ManifestID `json:"previousRoot"`
			Root      objectrepo.ManifestID `json:"root"`
			Revision  uint64                `json:"headRevision"`
		}
		if e.SourceSequence != revision || json.Unmarshal(e.Payload, &head) != nil ||
			head.Workspace != workspace || head.Root != root {
			break
		}
		switch head.Type {
		case "fileHistory.headPublished", "fileHistory.snapshotRestored":
			if head.Revision != revision {
				return chain, nil
			}
		case "conflict.resolved":
			// Conflict publication uses the source sequence as the head revision.
		default:
			return chain, nil
		}
		chain = append(chain, pathPublication{root, e.OccurredAt, head.Type == "fileHistory.snapshotRestored"})
		root = head.Previous
		revision--
	}
	return chain, nil
}

type pathHistoryReader struct {
	service *Service
	chain   []pathPublication
	current map[string]currentLocation
	cursor  pathHistoryCursor
	index   int
}

func (r *pathHistoryReader) snapshot(ctx context.Context, index int, wanted map[string]pathState) (map[string]pathState, error) {
	root := r.chain[index].root
	manifest, err := r.service.repository.GetManifest(ctx, root)
	if err != nil {
		return nil, err
	}
	ws := r.service.coordinatorWorkspaceID()
	if manifest.ID != root || manifest.Name != "filehistory-root" || manifest.Labels["type"] != "filehistory-root" || manifest.Labels["workspaceId"] != ws {
		return nil, ErrStateCorrupt
	}
	docs, _, err := validatedRootMetadata(manifest.Payload, ws)
	if err != nil {
		return nil, err
	}
	out := map[string]pathState{}
	for id := range wanted {
		if d, ok := docs[id]; ok {
			out[id] = pathState{d.RelativePath, d.Status, d.TopologyRevision}
		}
	}
	return out, nil
}

func (r *pathHistoryReader) more(result *PathHistoryResult) error {
	// Carry the overlap root, not the contents of the history. It must
	// match the next independently verified source window before any lookup.
	r.cursor.At += uint64(r.index)
	r.cursor.AtRoot = r.chain[r.index].root
	raw, err := json.Marshal(r.cursor)
	if err != nil {
		return err
	}
	result.NextCursor = base64.RawURLEncoding.EncodeToString(raw)
	return nil
}

func earlierLocations(states map[string]pathState) {
	for id, d := range states {
		if d.topology <= 1 {
			delete(states, id)
		}
	}
}

// Each move, rename, removal and restore advances TopologyRevision. Content
// saves don't. Probe wider intervals while the per-document clocks agree,
// then narrow to adjacent published roots before reporting a transition.
func (r *pathHistoryReader) read(ctx context.Context, states map[string]pathState, result *PathHistoryResult) error {
	budget := pathHistoryReadLimit
	if r.cursor.At > 0 {
		snapshot, err := r.snapshot(ctx, 0, states)
		if errors.Is(err, objectrepo.ErrNotFound) {
			result.Incomplete = true
			return nil
		}
		if err != nil {
			return err
		}
		budget--
		states = snapshot
		earlierLocations(states)
	}
	if len(states) == 0 && *r.cursor.LastID != "" {
		return ErrDocumentQueryInvalid
	}
	step := 1
	for len(states) > 0 {
		if err := ctx.Err(); err != nil {
			return err
		}
		step = min(step, len(r.chain)-1-r.index)
		if step == 0 {
			if len(r.chain) == auditledger.SourceWindowSize && r.cursor.Revision-r.cursor.At > uint64(len(r.chain)) {
				return r.more(result)
			}
			result.Incomplete = true
			return nil
		}
		if budget == 0 {
			return r.more(result)
		}
		before, err := r.snapshot(ctx, r.index+step, states)
		budget--
		if err != nil {
			if !errors.Is(err, objectrepo.ErrNotFound) {
				return err
			}
			// A narrower probe may still prove a change, but cannot undo
			// the missing evidence, even if a later step skips this root.
			result.Incomplete = true
			if step == 1 {
				return nil
			}
			step /= 2
			continue
		}
		changed := !maps.Equal(states, before)
		if step > 1 && changed {
			step /= 2
			continue
		}
		advanced := step
		if changed || *r.cursor.LastID != "" {
			if err := r.capture(states, before, result); err != nil || result.NextCursor != "" {
				return err
			}
			step = 1
		} else {
			step *= 2
		}
		states = before
		earlierLocations(states)
		r.index += advanced
		*r.cursor.LastID = ""
		r.cursor.BatchOffset = 0
	}
	return nil
}

// A single organization can affect more documents than one result page.
func (r *pathHistoryReader) capture(after, before map[string]pathState, result *PathHistoryResult) error {
	var ids []string
	for id, next := range after {
		prior, ok := before[id]
		if !ok {
			result.Incomplete = true
			continue
		}
		if prior.topology > next.topology || prior.topology == next.topology && prior != next {
			return ErrStateCorrupt
		}
		// A restored tombstone can name a path from a different branch.
		// Only a published active state proves a former location.
		if prior.status == DocumentActive &&
			(next.status == DocumentDeleted || prior.path != next.path) &&
			strings.Contains(strings.ToLower(prior.path), r.cursor.Keyword) {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	if offset := r.cursor.BatchOffset; offset > 0 {
		// Rebuild the same match order from the two already loaded roots.
		// A different matching ID must not silently skip the next record.
		if offset >= len(ids) || ids[offset-1] != *r.cursor.LastID {
			return ErrDocumentQueryInvalid
		}
		ids = ids[offset:]
	}
	for _, id := range ids {
		if len(result.Items) == pathHistoryPageSize {
			return r.more(result)
		}
		item := r.current[id]
		kind, nextPath := "change", after[id].path
		if after[id].status == DocumentDeleted {
			// Record the removal time and the active location today. The
			// reactivation itself may be many windows away, even at the same path.
			kind, nextPath = "reactivation", item.path
		} else if r.chain[r.index].snapshotRestore {
			kind = "snapshotRestore"
		}
		result.Items = append(result.Items, PathChange{
			DocumentID: id, EffectiveRevisionID: item.effective, CurrentPath: item.path,
			PreviousPath: before[id].path, NextPath: nextPath, ChangeKind: kind, ChangedAt: r.chain[r.index].at,
		})
		*r.cursor.LastID = id
		r.cursor.BatchOffset++
	}
	return nil
}
