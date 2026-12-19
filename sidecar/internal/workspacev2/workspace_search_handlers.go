package workspacev2

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"reflect"
	"sort"
	"strings"
	"time"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/attachments"
	contracts "github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	"github.com/vibetable/vibetable/sidecar/internal/protocolv2"
	"github.com/vibetable/vibetable/sidecar/internal/workspacesearch"
)

func (runtime *Runtime) registerWorkspaceSearchHandlers() {
	runtime.dispatcher.Register(
		"workspaceSearch.query", protocolv2.WorkspaceScope, runtime.queryWorkspaceSearch,
	)
	runtime.dispatcher.Register(
		"workspaceSearch.resolveHit", protocolv2.WorkspaceScope, runtime.resolveWorkspaceSearchHit,
	)
	runtime.dispatcher.Register(
		"workspaceSearch.status", protocolv2.WorkspaceScope, runtime.workspaceSearchStatus,
	)
	runtime.dispatcher.Register(
		"workspaceSearch.rebuild", protocolv2.WorkspaceScope, runtime.rebuildWorkspaceSearch,
	)
	runtime.dispatcher.Register(
		"workspaceSearch.cancel", protocolv2.WorkspaceScope, runtime.cancelWorkspaceSearch,
	)
}

func (runtime *Runtime) resolveWorkspaceSearchHit(
	ctx context.Context, _ json.RawMessage, paramsRaw json.RawMessage,
) (any, error) {
	params, err := decodeStrict[contracts.SearchResolveRequest](paramsRaw)
	if err != nil || !validSearchResolveRequest(params) {
		return nil, errors.New("workspace_search.request_invalid")
	}
	// Two clicks can repair unrelated rows of the same generation. Re-read
	// authority once on a lost publication, never replay the old changes over
	// a newer checkpoint or keep extracting files under sustained contention.
	for range 2 {
		base, err := runtime.search.ProjectionSnapshot(ctx)
		if err != nil {
			return nil, publicSearchError(err)
		}
		if base.RebuildRequired {
			return nil, errors.New(workspacesearch.RestoreRebuildRequiredCode)
		}
		changes, err := runtime.authoritativeSearchSourcesForHit(ctx, params)
		if err != nil {
			return nil, publicSearchError(err)
		}
		if changes == nil {
			return contracts.SearchResolveResult{Status: "current", Hit: params.Hit}, nil
		}
		err = runtime.search.ApplyProjectionChanges(ctx, base.Generation, *changes, base.Checkpoint)
		if errors.Is(err, workspacesearch.ErrProjectionSuperseded) {
			continue
		}
		if err != nil {
			return nil, publicSearchError(err)
		}
		candidate, found := resolveSourceCandidate(params, changes.Sources)
		if !found {
			return nil, errors.New("workspace_search.hit_missing")
		}
		return contracts.SearchResolveResult{Status: "stale", Hit: workspacesearch.HitFromSource(candidate)}, nil
	}
	return nil, errors.New("workspace_search.busy")
}

func validSearchResolveRequest(params contracts.SearchResolveRequest) bool {
	hit, target := params.Hit, params.Hit.OpenTarget
	if params.ContractVersion != workspacesearch.ContractVersion ||
		(params.Scope != "current" && params.Scope != "history") ||
		hit.ContractVersion != workspacesearch.ContractVersion || hit.Kind != target.Kind {
		return false
	}
	switch hit.Kind {
	case "record":
		return target.TableId != nil && target.RecordId != nil &&
			target.FieldId == nil && target.DocumentId == nil &&
			hit.CanonicalId == *target.TableId+":"+*target.RecordId
	case "attachment":
		return target.TableId != nil && target.RecordId != nil && target.FieldId != nil &&
			target.DocumentId == nil && strings.HasPrefix(
			hit.CanonicalId,
			strings.Join([]string{*target.TableId, *target.RecordId, *target.FieldId}, ":")+":",
		)
	case "file":
		return target.DocumentId != nil && target.TableId == nil &&
			target.RecordId == nil && target.FieldId == nil &&
			hit.CanonicalId == *target.DocumentId
	default:
		return false
	}
}

// A nil change set means the indexed hit was verified against its authority.
// An expired hit always returns a complete replacement for the affected key.
func (runtime *Runtime) authoritativeSearchSourcesForHit(
	ctx context.Context,
	params contracts.SearchResolveRequest,
) (*workspacesearch.ProjectionChanges, error) {
	hit := params.Hit
	target := hit.OpenTarget
	if hit.Kind != "file" {
		tableID, recordID := *target.TableId, *target.RecordId
		sources, err := runtime.collectRecordSearchSources(ctx, tableID, recordID)
		if err != nil {
			return nil, err
		}
		candidate, found := resolveSourceCandidate(params, sources)
		if found && authoritativeHitEqual(hit, workspacesearch.HitFromSource(candidate)) {
			return nil, nil
		}
		return &workspacesearch.ProjectionChanges{
			Records: []workspacesearch.RecordProjectionKey{{TableID: tableID, RecordID: recordID}},
			Sources: sources,
		}, nil
	}

	documentID := *target.DocumentId
	changes := &workspacesearch.ProjectionChanges{Documents: []string{documentID}}
	document, err := runtime.history.Inspect(documentID)
	if errors.Is(err, filehistory.ErrDocumentNotFound) {
		return changes, nil
	}
	if err != nil {
		return nil, err
	}
	summary, err := document.Summary()
	if err != nil {
		return nil, err
	}
	// Rechecking one click needs only the requested revision. If it changed,
	// replace all versions together, retaining the extraction we already did.
	var extracted *workspacesearch.SourceDocument
	if params.Scope == "history" ||
		(document.Status == filehistory.DocumentActive && hit.SourceRevision == document.EffectiveRevisionID) {
		for _, revision := range document.Revisions {
			if revision.RevisionID != hit.SourceRevision {
				continue
			}
			selected := runtime.fileSearchSource(ctx, summary, revision)
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			if authoritativeHitEqual(hit, workspacesearch.HitFromSource(selected)) {
				return nil, nil
			}
			extracted = &selected
			break
		}
	}
	changes.Sources, err = runtime.appendFileSearchSources(ctx, nil, summary, document.Revisions, extracted)
	return changes, err
}

func resolveSourceCandidate(
	params contracts.SearchResolveRequest,
	sources []workspacesearch.SourceDocument,
) (workspacesearch.SourceDocument, bool) {
	for _, source := range sources {
		if source.Kind != params.Hit.Kind || source.CanonicalID != params.Hit.CanonicalId {
			continue
		}
		if params.Scope == "history" && source.Kind == "file" {
			if source.SourceRevision == params.Hit.SourceRevision {
				return source, true
			}
			continue
		}
		if source.Current && source.Status != "deleted" {
			return source, true
		}
	}
	return workspacesearch.SourceDocument{}, false
}

func authoritativeHitEqual(indexed contracts.SearchHit, authority contracts.SearchHit) bool {
	return indexed.HitId == authority.HitId &&
		indexed.Kind == authority.Kind &&
		indexed.CanonicalId == authority.CanonicalId &&
		indexed.Title == authority.Title &&
		indexed.SourceRevision == authority.SourceRevision &&
		indexed.RevisionTime == authority.RevisionTime &&
		reflect.DeepEqual(indexed.Metadata, authority.Metadata) &&
		reflect.DeepEqual(indexed.OpenTarget, authority.OpenTarget)
}

func (runtime *Runtime) queryWorkspaceSearch(
	ctx context.Context, _ json.RawMessage, paramsRaw json.RawMessage,
) (any, error) {
	params, err := decodeStrict[contracts.SearchRequest](paramsRaw)
	if err != nil {
		return nil, errors.New("workspace_search.request_invalid")
	}
	runtime.searchMu.Lock()
	status := runtime.searchStatus
	runtime.searchMu.Unlock()
	if status.State == "degraded" || status.State == "failed" {
		if status.ErrorCode != nil {
			return nil, errors.New(*status.ErrorCode)
		}
		return nil, errors.New("workspace_search.unavailable")
	}
	result, err := runtime.search.Query(ctx, params)
	if err != nil {
		return nil, publicSearchError(err)
	}
	return result, nil
}

func (runtime *Runtime) workspaceSearchStatus(
	ctx context.Context, _ json.RawMessage, paramsRaw json.RawMessage,
) (any, error) {
	if _, err := decodeStrict[struct{}](paramsRaw); err != nil {
		return nil, errors.New("workspace_search.request_invalid")
	}
	return runtime.currentSearchStatus(ctx)
}

func (runtime *Runtime) currentSearchStatus(ctx context.Context) (contracts.SearchStatus, error) {
	runtime.searchMu.Lock()
	status := runtime.searchStatus
	runtime.searchMu.Unlock()
	if status.State == "building" || status.State == "failed" || status.State == "degraded" {
		return status, nil
	}
	return runtime.search.Status(ctx)
}

func (runtime *Runtime) rebuildWorkspaceSearch(
	ctx context.Context, _ json.RawMessage, paramsRaw json.RawMessage,
) (any, error) {
	if _, err := decodeStrict[struct{}](paramsRaw); err != nil {
		return nil, errors.New("workspace_search.request_invalid")
	}
	target, _, err := runtime.searchProjectionSourceTail(ctx)
	if err != nil {
		return nil, publicSearchError(err)
	}
	return runtime.startWorkspaceSearchRebuild(ctx, target, "manual")
}

func (runtime *Runtime) startWorkspaceSearchRebuild(
	ctx context.Context,
	target workspacesearch.ProjectionCheckpoint,
	reason string,
) (contracts.SearchStatus, error) {
	runtime.searchMu.Lock()
	if err := ctx.Err(); err != nil {
		runtime.searchMu.Unlock()
		return contracts.SearchStatus{}, err
	}
	// Quiescing or a user cancellation can race the worker's source read.
	// Only a new manual request may resume indexing after that boundary.
	if runtime.searchTaskCancel != nil || (runtime.searchProjectionPaused && reason != "manual") {
		status := runtime.searchStatus
		runtime.searchMu.Unlock()
		return status, nil
	}
	current, err := runtime.search.Status(ctx)
	if err != nil {
		runtime.searchMu.Unlock()
		return contracts.SearchStatus{}, publicSearchError(err)
	}
	taskContext, cancel := context.WithCancel(context.Background())
	checkpoint := "collecting:" + reason
	runtime.searchStatus = contracts.SearchStatus{
		State: "building", Generation: current.Generation, Checkpoint: &checkpoint,
	}
	runtime.searchProjectionPaused = false
	runtime.searchTaskCancel = cancel
	status := runtime.searchStatus
	runtime.searchTaskWG.Add(1)
	runtime.searchMu.Unlock()
	go runtime.runWorkspaceSearchRebuild(taskContext, target)
	return status, nil
}

func (runtime *Runtime) cancelWorkspaceSearch(
	ctx context.Context, _ json.RawMessage, paramsRaw json.RawMessage,
) (any, error) {
	if _, err := decodeStrict[struct{}](paramsRaw); err != nil {
		return nil, errors.New("workspace_search.request_invalid")
	}
	runtime.searchMu.Lock()
	if runtime.searchTaskCancel == nil {
		runtime.searchMu.Unlock()
		return runtime.currentSearchStatus(ctx)
	}
	defer runtime.searchMu.Unlock()
	checkpoint := "cancelling"
	runtime.searchStatus.Checkpoint = &checkpoint
	runtime.searchTaskCancel()
	return runtime.searchStatus, nil
}

func (runtime *Runtime) runWorkspaceSearchRebuild(
	ctx context.Context, target workspacesearch.ProjectionCheckpoint,
) {
	defer runtime.searchTaskWG.Done()
	sources, err := runtime.collectSearchSources(ctx)
	if err == nil {
		total := int64(len(sources))
		checkpoint := "indexing"
		runtime.searchMu.Lock()
		runtime.searchStatus.Total = &total
		runtime.searchStatus.Checkpoint = &checkpoint
		runtime.searchMu.Unlock()
		err = runtime.search.RebuildProjection(ctx, sources, target, func(processed, total int) {
			totalValue := int64(total)
			runtime.searchMu.Lock()
			runtime.searchStatus.Processed = int64(processed)
			runtime.searchStatus.Total = &totalValue
			runtime.searchMu.Unlock()
		})
	}
	var ready contracts.SearchStatus
	var statusErr error
	if err == nil {
		ready, statusErr = runtime.search.Status(context.Background())
	}

	// Publish the terminal state and retire the cancellation handle together.
	// A cancel arriving after commit must not pause the newly ready index.
	runtime.searchMu.Lock()
	defer runtime.searchMu.Unlock()
	runtime.searchTaskCancel()
	runtime.searchTaskCancel = nil
	if err == nil && statusErr == nil {
		runtime.searchStatus = ready
		return
	}
	code := "workspace_search.status_failed"
	runtime.searchStatus.State = "failed"
	if err != nil {
		code = publicSearchError(err).Error()
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			runtime.searchStatus.State = "degraded"
		}
		// A busy database can recover on the next worker poll. Cancellation
		// and persistent failures require an explicit rebuild.
		if code != "workspace_search.busy" {
			runtime.searchProjectionPaused = true
		}
	}
	runtime.searchStatus.ErrorCode = &code
	runtime.searchStatus.Checkpoint = nil
}

type businessOutboxBounds struct {
	Minimum int64 `db:"minimum"`
	Maximum int64 `db:"maximum"`
	Count   int64 `db:"count"`
}

type businessProjectionEventRow struct {
	RowID       int64  `db:"row_id"`
	EventID     string `db:"event_id"`
	PayloadJSON string `db:"payload_json"`
}

func (runtime *Runtime) searchProjectionSourceTail(
	ctx context.Context,
) (workspacesearch.ProjectionCheckpoint, businessOutboxBounds, error) {
	var bounds businessOutboxBounds
	if err := runtime.app.DB().NewQuery(`
		SELECT COALESCE(MIN(rowid), 0) AS minimum,
		       COALESCE(MAX(rowid), 0) AS maximum,
		       COUNT(*) AS count
		FROM vibetable_outbox
		WHERE topic = 'data.changed'
	`).WithContext(ctx).One(&bounds); err != nil {
		return workspacesearch.ProjectionCheckpoint{}, bounds, err
	}
	var fileRevision uint64
	head, found, err := runtime.headStore.Load(ctx, runtime.manifest.WorkspaceID)
	if err != nil {
		return workspacesearch.ProjectionCheckpoint{}, bounds, err
	}
	if found {
		fileRevision = head.Revision
	}
	_, counters := runtime.coordinator.Current()
	return workspacesearch.ProjectionCheckpoint{
		BusinessOutboxRowID: bounds.Maximum,
		FileHeadRevision:    fileRevision,
		MutationRevision:    counters.MutationRevision,
	}, bounds, nil
}

func (runtime *Runtime) startSearchProjectionWorker() {
	if runtime.searchProjectionCancel != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	runtime.searchProjectionCancel = cancel
	runtime.searchProjectionWG.Add(1)
	go runtime.runSearchProjectionWorker(ctx)
}

// quiesceWorkspaceSearch cancels and joins both search owners before a restore
// invalidates the derived database or Runtime.Close closes it. Joining is the
// ownership boundary: cancellation alone does not prove an in-flight SQLite
// transaction has released its lock.
func (runtime *Runtime) quiesceWorkspaceSearch() {
	runtime.backgroundMu.Lock()
	defer runtime.backgroundMu.Unlock()

	runtime.searchMu.Lock()
	projectionCancel := runtime.searchProjectionCancel
	runtime.searchProjectionCancel = nil
	rebuildCancel := runtime.searchTaskCancel
	runtime.searchProjectionPaused = true
	runtime.searchMu.Unlock()

	if projectionCancel != nil {
		projectionCancel()
	}
	if rebuildCancel != nil {
		rebuildCancel()
	}
	runtime.searchProjectionWG.Wait()
	runtime.searchTaskWG.Wait()
	runtime.searchMu.Lock()
	runtime.searchTaskCancel = nil
	runtime.searchMu.Unlock()
}

func (runtime *Runtime) runSearchProjectionWorker(ctx context.Context) {
	defer runtime.searchProjectionWG.Done()
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		default:
		}
		if err := runtime.ensureSearchProjection(ctx); err != nil {
			code := publicSearchError(err).Error()
			runtime.searchMu.Lock()
			if ctx.Err() == nil && runtime.searchTaskCancel == nil && !runtime.searchProjectionPaused {
				runtime.searchStatus = contracts.SearchStatus{
					State: "degraded", ErrorCode: &code,
				}
			}
			runtime.searchMu.Unlock()
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (runtime *Runtime) ensureSearchProjection(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	runtime.searchMu.Lock()
	active := runtime.searchTaskCancel != nil
	paused := runtime.searchProjectionPaused
	runtime.searchMu.Unlock()
	if active || paused {
		return nil
	}
	base, err := runtime.search.ProjectionSnapshot(ctx)
	if err != nil {
		return err
	}
	current := base.Checkpoint
	target, bounds, err := runtime.searchProjectionSourceTail(ctx)
	if err != nil {
		return err
	}
	if base.Generation != 0 && !base.RebuildRequired && current == target {
		// A temporary read failure must not block queries until the next write.
		// Manual cancellation stays paused until the user explicitly rebuilds.
		runtime.searchMu.Lock()
		state := runtime.searchStatus.State
		if (state == "degraded" || state == "failed") && runtime.searchTaskCancel == nil && !runtime.searchProjectionPaused {
			runtime.searchStatus = contracts.SearchStatus{}
		}
		runtime.searchMu.Unlock()
		return nil
	}
	if requiresFullSearchProjection(base, target, bounds) {
		_, err = runtime.startWorkspaceSearchRebuild(ctx, target, "full-rebuild")
		return err
	}
	changes, requiresFull, err := runtime.collectSearchProjectionChanges(ctx, current, target)
	if err != nil {
		return err
	}
	if requiresFull {
		_, err = runtime.startWorkspaceSearchRebuild(ctx, target, "source-contract-change")
		return err
	}
	err = runtime.search.ApplyProjectionChanges(ctx, base.Generation, changes, target)
	if errors.Is(err, workspacesearch.ErrProjectionSuperseded) {
		// Recollect from the promoted checkpoint on the next worker tick.
		return nil
	}
	if err != nil {
		return err
	}
	ready, err := runtime.search.Status(ctx)
	if err != nil {
		return err
	}
	runtime.searchMu.Lock()
	if runtime.searchTaskCancel == nil && !runtime.searchProjectionPaused {
		runtime.searchStatus = ready
	}
	runtime.searchMu.Unlock()
	return nil
}

func requiresFullSearchProjection(
	base workspacesearch.ProjectionSnapshot,
	target workspacesearch.ProjectionCheckpoint,
	bounds businessOutboxBounds,
) bool {
	current := base.Checkpoint
	return base.RebuildRequired || base.Generation == 0 ||
		(bounds.Count > 0 && current.BusinessOutboxRowID < bounds.Minimum) ||
		target.BusinessOutboxRowID < current.BusinessOutboxRowID ||
		target.FileHeadRevision < current.FileHeadRevision ||
		target.MutationRevision < current.MutationRevision
}

func (runtime *Runtime) collectSearchProjectionChanges(
	ctx context.Context,
	current workspacesearch.ProjectionCheckpoint,
	target workspacesearch.ProjectionCheckpoint,
) (workspacesearch.ProjectionChanges, bool, error) {
	changes := workspacesearch.ProjectionChanges{}
	recordKeys := []workspacesearch.RecordProjectionKey{}
	if target.BusinessOutboxRowID != current.BusinessOutboxRowID {
		var rows []businessProjectionEventRow
		if err := runtime.app.DB().NewQuery(`
			SELECT rowid AS row_id, event_id, payload_json
			FROM vibetable_outbox
			WHERE topic = 'data.changed' AND rowid > {:after} AND rowid <= {:target}
			ORDER BY rowid ASC
		`).Bind(dbx.Params{
			"after": current.BusinessOutboxRowID, "target": target.BusinessOutboxRowID,
		}).WithContext(ctx).All(&rows); err != nil {
			return changes, false, err
		}
		if len(rows) == 0 || rows[len(rows)-1].RowID != target.BusinessOutboxRowID {
			return changes, true, nil
		}
		keys, requiresFull, err := recordProjectionKeys(ctx, rows)
		if err != nil || requiresFull {
			return changes, requiresFull, err
		}
		recordKeys = keys
	}
	for _, key := range recordKeys {
		changes.Records = append(changes.Records, key)
		sources, err := runtime.collectRecordSearchSources(ctx, key.TableID, key.RecordID)
		if err != nil {
			return changes, false, err
		}
		changes.Sources = append(changes.Sources, sources...)
	}
	if target.FileHeadRevision != current.FileHeadRevision {
		documents, sources, err := runtime.collectChangedFileSearchSources(ctx)
		if err != nil {
			return changes, false, err
		}
		changes.Documents = append(changes.Documents, documents...)
		changes.Sources = append(changes.Sources, sources...)
	}
	return changes, false, nil
}

func recordProjectionKeys(
	ctx context.Context,
	rows []businessProjectionEventRow,
) ([]workspacesearch.RecordProjectionKey, bool, error) {
	unique := map[workspacesearch.RecordProjectionKey]struct{}{}
	for _, row := range rows {
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
		var event mutation.DataChangedEvent
		if mutation.DecodeStrict([]byte(row.PayloadJSON), &event) != nil ||
			event.ContractVersion != mutation.ContractVersion ||
			event.Topic != "data.changed" || event.EventID != row.EventID {
			return nil, false, errors.New("workspace_search.outbox_corrupt")
		}
		if event.Operation == mutation.DataChangeSchema ||
			event.TableID == "metadata:content_profiles" ||
			!validIncrementalRecordEvent(event) {
			return nil, true, nil
		}
		for _, recordID := range event.RecordIDs {
			unique[workspacesearch.RecordProjectionKey{
				TableID: event.TableID, RecordID: recordID,
			}] = struct{}{}
		}
	}
	result := make([]workspacesearch.RecordProjectionKey, 0, len(unique))
	for key := range unique {
		result = append(result, key)
	}
	sort.Slice(result, func(left, right int) bool {
		if result[left].TableID == result[right].TableID {
			return result[left].RecordID < result[right].RecordID
		}
		return result[left].TableID < result[right].TableID
	})
	return result, false, nil
}

func validIncrementalRecordEvent(event mutation.DataChangedEvent) bool {
	if strings.TrimSpace(event.TableID) == "" ||
		strings.HasPrefix(event.TableID, "metadata:") || len(event.RecordIDs) == 0 {
		return false
	}
	for _, recordID := range event.RecordIDs {
		if strings.TrimSpace(recordID) == "" {
			return false
		}
	}
	return true
}

func (runtime *Runtime) collectSearchSources(ctx context.Context) ([]workspacesearch.SourceDocument, error) {
	sources := make([]workspacesearch.SourceDocument, 0)
	records, err := runtime.collectContentProfileSources(ctx)
	if err != nil {
		return nil, err
	}
	sources = append(sources, records...)
	attachments, err := runtime.collectAttachmentSearchSources(ctx)
	if err != nil {
		return nil, err
	}
	sources = append(sources, attachments...)
	files, err := runtime.collectFileSearchSources(ctx)
	if err != nil {
		return nil, err
	}
	sources = append(sources, files...)
	return sources, nil
}

func (runtime *Runtime) collectContentProfileSources(ctx context.Context) ([]workspacesearch.SourceDocument, error) {
	profiles, err := runtime.app.FindRecordsByFilter("vibetable_content_profiles", "", "", 0, 0)
	if err != nil {
		return nil, err
	}
	sources := make([]workspacesearch.SourceDocument, 0)
	for _, profileRecord := range profiles {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		var profile contracts.ContentProfile
		raw, err := json.Marshal(profileRecord.GetRaw("payload_json"))
		if err != nil || json.Unmarshal(raw, &profile) != nil {
			return nil, errors.New("workspace_search.profile_invalid")
		}
		tableMetadata, err := runtime.app.FindFirstRecordByFilter(
			"vibetable_tables", "table_id={:table}", dbx.Params{"table": profile.TableId},
		)
		if err != nil {
			return nil, err
		}
		physicalTable := tableMetadata.GetString("physical_name")
		fieldRecords, err := runtime.app.FindRecordsByFilter(
			"vibetable_fields", "table_id={:table}", "", 0, 0,
			dbx.Params{"table": profile.TableId},
		)
		if err != nil {
			return nil, err
		}
		physicalByID := make(map[string]string, len(fieldRecords))
		for _, field := range fieldRecords {
			physicalByID[field.GetString("field_id")] = field.GetString("physical_name")
		}
		rows, err := runtime.app.FindRecordsByFilter(physicalTable, "", "", 0, 0)
		if err != nil {
			return nil, err
		}
		if len(rows) > 100_000 {
			return nil, errors.New("workspace_search.record_capacity_exceeded")
		}
		for _, row := range rows {
			sources = append(sources, recordSearchSource(profile, physicalByID, row))
		}
	}
	return sources, nil
}

func recordSearchSource(
	profile contracts.ContentProfile,
	physicalByID map[string]string,
	row *core.Record,
) workspacesearch.SourceDocument {
	values := make([]string, 0, len(profile.SearchableFieldIds))
	for _, fieldID := range profile.SearchableFieldIds {
		values = append(values, searchableValue(row.GetRaw(physicalByID[fieldID])))
	}
	title := searchableValue(row.GetRaw(physicalByID[profile.TitleFieldId]))
	if title == "" {
		title = row.Id
	}
	tableID, recordID := profile.TableId, row.Id
	return workspacesearch.SourceDocument{
		Kind: "record", CanonicalID: profile.TableId + ":" + row.Id,
		Title: title, Body: strings.Join(values, "\n"),
		SourceRevision: stableSourceRevision(values, row.Id),
		RevisionTime:   recordTime(row), TableID: &tableID, RecordID: &recordID,
		Status: "active", Current: true,
		Metadata:   []contracts.SearchMetadataItem{{Key: "tableId", Value: profile.TableId}},
		OpenTarget: contracts.SearchOpenTarget{Kind: "record", TableId: &tableID, RecordId: &recordID},
	}
}

func (runtime *Runtime) collectRecordSearchSources(
	ctx context.Context,
	tableID string,
	recordID string,
) ([]workspacesearch.SourceDocument, error) {
	profiles, err := runtime.app.FindRecordsByFilter(
		"vibetable_content_profiles", "", "", 0, 0,
	)
	if err != nil {
		return nil, err
	}
	var selected *contracts.ContentProfile
	for _, profileRecord := range profiles {
		var profile contracts.ContentProfile
		raw, marshalErr := json.Marshal(profileRecord.GetRaw("payload_json"))
		if marshalErr != nil || json.Unmarshal(raw, &profile) != nil {
			return nil, errors.New("workspace_search.profile_invalid")
		}
		if profile.TableId == tableID {
			selected = &profile
			break
		}
	}
	sources := make([]workspacesearch.SourceDocument, 0)
	if selected != nil {
		tableMetadata, findErr := runtime.app.FindFirstRecordByFilter(
			"vibetable_tables", "table_id={:table}", dbx.Params{"table": tableID},
		)
		if findErr != nil && !errors.Is(findErr, sql.ErrNoRows) {
			return nil, findErr
		}
		if findErr == nil {
			fieldRecords, fieldErr := runtime.app.FindRecordsByFilter(
				"vibetable_fields", "table_id={:table}", "", 0, 0,
				dbx.Params{"table": tableID},
			)
			if fieldErr != nil {
				return nil, fieldErr
			}
			physicalByID := make(map[string]string, len(fieldRecords))
			for _, field := range fieldRecords {
				physicalByID[field.GetString("field_id")] = field.GetString("physical_name")
			}
			row, rowErr := runtime.app.FindRecordById(
				tableMetadata.GetString("physical_name"), recordID,
			)
			if rowErr != nil && !errors.Is(rowErr, sql.ErrNoRows) {
				return nil, rowErr
			}
			if rowErr == nil {
				sources = append(sources, recordSearchSource(*selected, physicalByID, row))
			}
		}
	}
	attachments, err := runtime.collectAttachmentSearchSourcesForRecord(ctx, tableID, recordID)
	if err != nil {
		return nil, err
	}
	return append(sources, attachments...), nil
}

func (runtime *Runtime) collectAttachmentSearchSources(ctx context.Context) ([]workspacesearch.SourceDocument, error) {
	records, err := runtime.app.FindRecordsByFilter("vibetable_attachment_meta", "", "", 0, 0)
	if err != nil {
		return nil, err
	}
	sources := make([]workspacesearch.SourceDocument, 0, len(records))
	for _, record := range records {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		sources = append(sources, runtime.attachmentSearchSource(ctx, record))
	}
	return sources, nil
}

func (runtime *Runtime) collectAttachmentSearchSourcesForRecord(
	ctx context.Context,
	tableID string,
	recordID string,
) ([]workspacesearch.SourceDocument, error) {
	records, err := runtime.app.FindRecordsByFilter(
		"vibetable_attachment_meta",
		"table_id={:table} && record_id={:record}", "", 0, 0,
		dbx.Params{"table": tableID, "record": recordID},
	)
	if err != nil {
		return nil, err
	}
	sources := make([]workspacesearch.SourceDocument, 0, len(records))
	for _, record := range records {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		sources = append(sources, runtime.attachmentSearchSource(ctx, record))
	}
	return sources, nil
}

func (runtime *Runtime) attachmentSearchSource(
	ctx context.Context,
	record *core.Record,
) workspacesearch.SourceDocument {
	tableID, recordID, fieldID := record.GetString("table_id"), record.GetString("record_id"), record.GetString("field_id")
	name, mimeType := record.GetString("original_name"), record.GetString("mime")
	storedName := record.GetString("stored_name")
	size := int64(record.GetFloat("size"))
	canonical := strings.Join([]string{tableID, recordID, fieldID, storedName}, ":")
	body := strings.Join([]string{name, mimeType, fieldID}, " ")
	status := "unsupported"
	var extractionErrorCode *string
	download, openErr := attachments.OpenForIndex(
		ctx, runtime.app, tableID, recordID, fieldID, storedName, record.Id,
	)
	if openErr == nil {
		extraction := workspacesearch.Extract(
			ctx, name, mimeType, download.Reader, workspacesearch.DefaultExtractionLimits,
		)
		_ = download.Reader.Close()
		status = string(extraction.Status)
		extractionErrorCode = extraction.ErrorCode
		if extraction.Status == workspacesearch.ExtractionIndexed ||
			extraction.Status == workspacesearch.ExtractionTruncated {
			body += "\n" + extraction.Text
		}
	} else {
		status, extractionErrorCode = extractionOpenFailure(openErr)
	}
	return workspacesearch.SourceDocument{
		Kind: "attachment", CanonicalID: canonical, Title: name,
		Body:           body,
		SourceRevision: record.GetString("hash"), RevisionTime: recordTime(record),
		TableID: &tableID, RecordID: &recordID, FieldID: &fieldID,
		MIMEType: &mimeType, SizeBytes: &size, Status: status, Current: true,
		Metadata: extractionMetadata(
			[]contracts.SearchMetadataItem{{Key: "storedName", Value: storedName}},
			status, extractionErrorCode,
		),
		OpenTarget: contracts.SearchOpenTarget{Kind: "attachment", TableId: &tableID, RecordId: &recordID, FieldId: &fieldID},
	}
}

func (runtime *Runtime) collectFileSearchSources(ctx context.Context) ([]workspacesearch.SourceDocument, error) {
	summaries, err := runtime.queryAllFileSummaries(ctx)
	if err != nil {
		return nil, err
	}
	return runtime.collectFileSearchSourcesFor(ctx, summaries, nil)
}

func (runtime *Runtime) queryAllFileSummaries(
	ctx context.Context,
) ([]filehistory.FileDocumentSummary, error) {
	summaries, err := runtime.history.SnapshotSummaries(ctx, 10_000)
	if errors.Is(err, filehistory.ErrResourceLimit) {
		return nil, errors.New("workspace_search.file_capacity_exceeded")
	}
	return summaries, err
}

func (runtime *Runtime) collectFileSearchSourcesFor(
	ctx context.Context,
	summaries []filehistory.FileDocumentSummary,
	selected map[string]struct{},
) ([]workspacesearch.SourceDocument, error) {
	sources := make([]workspacesearch.SourceDocument, 0, len(summaries))
	for _, summary := range summaries {
		if selected != nil {
			if _, found := selected[summary.DocumentID]; !found {
				continue
			}
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		document, err := runtime.history.Inspect(summary.DocumentID)
		if err != nil {
			return nil, err
		}
		// Use metadata and revisions from one snapshot, even if a rename or a
		// restore happened since the list was read.
		current, err := document.Summary()
		if err != nil {
			return nil, err
		}
		sources, err = runtime.appendFileSearchSources(ctx, sources, current, document.Revisions, nil)
		if err != nil {
			return nil, err
		}
	}
	return sources, nil
}

func (runtime *Runtime) appendFileSearchSources(
	ctx context.Context, sources []workspacesearch.SourceDocument,
	summary filehistory.FileDocumentSummary, revisions []filehistory.Revision,
	extracted *workspacesearch.SourceDocument,
) ([]workspacesearch.SourceDocument, error) {
	for _, revision := range revisions {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if extracted != nil && revision.RevisionID == extracted.SourceRevision {
			sources = append(sources, *extracted)
		} else {
			sources = append(sources, runtime.fileSearchSource(ctx, summary, revision))
		}
	}
	return sources, ctx.Err()
}

func (runtime *Runtime) fileSearchSource(
	ctx context.Context, summary filehistory.FileDocumentSummary, revision filehistory.Revision,
) workspacesearch.SourceDocument {
	mimeType, size := revision.MimeType, revision.Size
	status := "failed"
	body := ""
	var extractionErrorCode *string
	_, content, openErr := runtime.history.OpenRevision(ctx, summary.DocumentID, revision.RevisionID)
	if openErr == nil {
		extraction := workspacesearch.Extract(
			ctx, summary.RelativePath, mimeType, content,
			workspacesearch.DefaultExtractionLimits,
		)
		_ = content.Close()
		status = string(extraction.Status)
		extractionErrorCode = extraction.ErrorCode
		if extraction.Status == workspacesearch.ExtractionIndexed ||
			extraction.Status == workspacesearch.ExtractionTruncated {
			body = extraction.Text
		}
	} else {
		status, extractionErrorCode = extractionOpenFailure(openErr)
	}
	extractionStatus := status
	if summary.Status == filehistory.DocumentDeleted {
		status = "deleted"
	}
	metadata := extractionMetadata([]contracts.SearchMetadataItem{
		{Key: "relativePath", Value: summary.RelativePath},
		{Key: "documentStatus", Value: string(summary.Status)},
	}, extractionStatus, extractionErrorCode)
	if revision.FormalVersion != nil {
		metadata = append(metadata, contracts.SearchMetadataItem{
			Key: "formalVersion", Value: float64(*revision.FormalVersion),
		})
	}
	return workspacesearch.SourceDocument{
		Kind: "file", CanonicalID: summary.DocumentID, Title: summary.DisplayName,
		Body: body, SourceRevision: revision.RevisionID,
		RevisionTime: revision.CreatedAt.UTC().Format(time.RFC3339Nano),
		DocumentID:   &summary.DocumentID, MIMEType: &mimeType,
		Extension: &summary.Extension, SizeBytes: &size,
		Status: status, Current: revision.RevisionID == summary.EffectiveRevisionID,
		Metadata:   metadata,
		OpenTarget: contracts.SearchOpenTarget{Kind: "file", DocumentId: &summary.DocumentID},
	}
}

func extractionMetadata(
	metadata []contracts.SearchMetadataItem,
	status string,
	errorCode *string,
) []contracts.SearchMetadataItem {
	metadata = append(metadata, contracts.SearchMetadataItem{Key: "extractionStatus", Value: status})
	if errorCode != nil {
		metadata = append(metadata, contracts.SearchMetadataItem{Key: "extractionErrorCode", Value: *errorCode})
	}
	return metadata
}

func extractionOpenFailure(err error) (string, *string) {
	status := string(workspacesearch.ExtractionFailed)
	code := "extract.source_unavailable"
	if errors.Is(err, context.DeadlineExceeded) {
		status, code = string(workspacesearch.ExtractionResourceLimited), "extract.timeout"
	} else if errors.Is(err, context.Canceled) {
		status, code = string(workspacesearch.ExtractionCancelled), "extract.cancelled"
	}
	return status, &code
}

func (runtime *Runtime) collectChangedFileSearchSources(
	ctx context.Context,
) ([]string, []workspacesearch.SourceDocument, error) {
	indexed, err := runtime.search.CurrentFileProjectionStates(ctx)
	if err != nil {
		return nil, nil, err
	}
	summaries, err := runtime.queryAllFileSummaries(ctx)
	if err != nil {
		return nil, nil, err
	}
	selected := make(map[string]struct{})
	for _, summary := range summaries {
		state, found := indexed[summary.DocumentID]
		if !found || !sameFileProjectionState(state, summary) {
			selected[summary.DocumentID] = struct{}{}
		}
		delete(indexed, summary.DocumentID)
	}
	for documentID := range indexed {
		selected[documentID] = struct{}{}
	}
	documents := make([]string, 0, len(selected))
	for documentID := range selected {
		documents = append(documents, documentID)
	}
	sort.Strings(documents)
	sources, err := runtime.collectFileSearchSourcesFor(ctx, summaries, selected)
	if err != nil {
		return nil, nil, err
	}
	return documents, sources, nil
}

func sameFileProjectionState(
	state workspacesearch.FileProjectionState,
	summary filehistory.FileDocumentSummary,
) bool {
	return state.SourceRevision == summary.EffectiveRevisionID &&
		state.Title == summary.DisplayName &&
		state.RelativePath == summary.RelativePath &&
		state.DocumentStatus == string(summary.Status) &&
		state.MIMEType == summary.MimeType &&
		state.Extension == summary.Extension &&
		state.SizeBytes == summary.SizeBytes
}

func publicSearchError(err error) error {
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return errors.New("workspace_search.cancelled")
	}
	return errors.New(workspacesearch.PublicErrorCode(err))
}

func searchableValue(value any) string {
	if value == nil {
		return ""
	}
	if text, ok := value.(string); ok {
		return text
	}
	raw, _ := json.Marshal(value)
	return string(raw)
}

func stableSourceRevision(values []string, identity string) string {
	digest := sha256.Sum256([]byte(identity + "\x00" + strings.Join(values, "\x00")))
	return "sha256:" + hex.EncodeToString(digest[:])
}

func recordTime(record *core.Record) string {
	value := record.GetDateTime("updated")
	if !value.IsZero() {
		return value.Time().UTC().Format(time.RFC3339Nano)
	}
	return time.Unix(0, 0).UTC().Format(time.RFC3339Nano)
}
