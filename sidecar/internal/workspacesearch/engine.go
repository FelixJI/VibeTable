package workspacesearch

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
	"modernc.org/sqlite"

	contracts "github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
)

const ContractVersion = "1.0"

const RestoreRebuildRequiredCode = "workspace_search.restore_rebuild_required"

type SourceDocument struct {
	Kind           string
	CanonicalID    string
	Title          string
	Body           string
	SourceRevision string
	RevisionTime   string
	TableID        *string
	RecordID       *string
	FieldID        *string
	DocumentID     *string
	MIMEType       *string
	Extension      *string
	SizeBytes      *int64
	Status         string
	Current        bool
	Metadata       []contracts.SearchMetadataItem
	OpenTarget     contracts.SearchOpenTarget
}

// HitFromSource creates the renderer-safe identity/open target projection used
// when a stale hit is re-read directly from its authority before navigation.
// Query-specific score, snippet, and highlights intentionally remain empty.
func HitFromSource(source SourceDocument) contracts.SearchHit {
	return contracts.SearchHit{
		ContractVersion: ContractVersion,
		HitId:           sourceHitID(source),
		Kind:            source.Kind,
		CanonicalId:     source.CanonicalID,
		Title:           source.Title,
		Highlights:      []string{},
		SourceRevision:  source.SourceRevision,
		RevisionTime:    source.RevisionTime,
		Metadata:        source.Metadata,
		OpenTarget:      source.OpenTarget,
	}
}

type Result struct {
	Hits       []contracts.SearchHit `json:"hits"`
	NextCursor *string               `json:"nextCursor"`
	Generation int64                 `json:"generation"`
}

type Error struct {
	Code string
	Path string
}

func (err *Error) Error() string { return err.Code }

type Engine struct {
	db *sql.DB
	// operations guards the engine lifecycle: Close takes it exclusively so
	// no statement races with storage teardown.
	operations sync.RWMutex
	// writes serializes the engine's own write transactions. SQLite allows
	// one writer per file, and pooled connections do not inherit the
	// per-connection busy_timeout PRAGMA, so two concurrent engine writers
	// (for example the projection worker and a resolveHit refresh) would
	// otherwise fail immediately with SQLITE_BUSY instead of queueing.
	// Readers stay lock-free and concurrent through WAL.
	writes    sync.Mutex
	closeOnce sync.Once
	closeErr  error
}

// ProjectionCheckpoint binds one promoted search generation to the exact
// durable source tails observed before collection started. Events committed
// after those tails are replayed by the projection worker on its next pass.
type ProjectionCheckpoint struct {
	BusinessOutboxRowID int64
	FileHeadRevision    uint64
	MutationRevision    uint64
}

// ProjectionSnapshot binds a worker's input to the generation it may replace.
type ProjectionSnapshot struct {
	Generation      int64
	RebuildRequired bool
	Checkpoint      ProjectionCheckpoint
}

var ErrProjectionSuperseded = errors.New("workspace_search.projection_superseded")

type RecordProjectionKey struct {
	TableID  string
	RecordID string
}

type ProjectionChanges struct {
	Records   []RecordProjectionKey
	Documents []string
	Sources   []SourceDocument
}

// FileProjectionState is the current-file subset needed to detect every
// searchable metadata change without extracting unchanged file contents.
type FileProjectionState struct {
	SourceRevision string
	Title          string
	RelativePath   string
	DocumentStatus string
	MIMEType       string
	Extension      string
	SizeBytes      int64
	Status         string
}

func Open(path string) (*Engine, error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	engine := &Engine{db: db}
	if err := engine.initialize(context.Background()); err != nil {
		return nil, errors.Join(err, engine.Close())
	}
	return engine, nil
}

func (engine *Engine) Close() error {
	if engine == nil {
		return nil
	}
	engine.closeOnce.Do(func() {
		engine.operations.Lock()
		defer engine.operations.Unlock()
		if engine.db == nil {
			return
		}
		var busy, logFrames, checkpointedFrames int
		checkpointErr := engine.db.QueryRow("PRAGMA wal_checkpoint(TRUNCATE)").Scan(
			&busy, &logFrames, &checkpointedFrames,
		)
		if checkpointErr == nil && busy != 0 {
			checkpointErr = fmt.Errorf(
				"workspace_search.checkpoint_busy: log=%d checkpointed=%d",
				logFrames,
				checkpointedFrames,
			)
		}
		engine.closeErr = errors.Join(checkpointErr, engine.db.Close())
	})
	return engine.closeErr
}

func (engine *Engine) initialize(ctx context.Context) error {
	for _, statement := range []string{
		`PRAGMA journal_mode=WAL`,
		`PRAGMA busy_timeout=250`,
	} {
		if _, err := engine.db.ExecContext(ctx, statement); err != nil {
			return fmt.Errorf("initialize workspace search: %w", err)
		}
	}
	tx, err := engine.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := initializeSearchSchema(ctx, tx); err != nil {
		return fmt.Errorf("initialize workspace search: %w", err)
	}
	return tx.Commit()
}

// PublicErrorCode reduces storage-engine details to the stable, content-free
// search diagnostics exposed across the workspace RPC boundary.
func PublicErrorCode(err error) string {
	var productErr *Error
	if errors.As(err, &productErr) {
		return productErr.Code
	}
	var sqliteErr *sqlite.Error
	if errors.As(err, &sqliteErr) {
		switch sqliteErr.Code() & 0xff {
		case 5, 6: // SQLITE_BUSY / SQLITE_LOCKED
			return "workspace_search.busy"
		case 11, 26: // SQLITE_CORRUPT / SQLITE_NOTADB
			return "workspace_search.corrupt"
		case 13: // SQLITE_FULL
			return "workspace_search.disk_full"
		case 8, 10, 14: // SQLITE_READONLY / SQLITE_IOERR / SQLITE_CANTOPEN
			return "workspace_search.storage_failed"
		}
	}
	return "workspace_search.internal_failed"
}

func (engine *Engine) FTS5Enabled(ctx context.Context) (bool, error) {
	engine.operations.RLock()
	defer engine.operations.RUnlock()
	var enabled int
	err := engine.db.QueryRowContext(
		ctx, `SELECT sqlite_compileoption_used('ENABLE_FTS5')`,
	).Scan(&enabled)
	return enabled == 1, err
}

func Normalize(value string) string {
	return norm.NFKC.String(cases.Fold().String(norm.NFKC.String(value)))
}

func (engine *Engine) Upsert(ctx context.Context, source SourceDocument) error {
	engine.operations.RLock()
	defer engine.operations.RUnlock()
	engine.writes.Lock()
	defer engine.writes.Unlock()
	tx, err := engine.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := insertSource(ctx, tx, source); err != nil {
		return err
	}
	if err := bumpGeneration(ctx, tx); err != nil {
		return err
	}
	return tx.Commit()
}

func insertSource(ctx context.Context, tx *sql.Tx, source SourceDocument) error {
	if err := validateSource(source); err != nil {
		return err
	}
	if source.Kind == "attachment" && source.Extension == nil {
		extension := strings.TrimPrefix(strings.ToLower(path.Ext(source.Title)), ".")
		source.Extension = &extension
	}
	metadata, err := json.Marshal(source.Metadata)
	if err != nil {
		return err
	}
	openTarget, err := json.Marshal(source.OpenTarget)
	if err != nil {
		return err
	}
	if source.Current {
		if _, err := tx.ExecContext(ctx,
			`UPDATE search_documents SET is_current=0
			 WHERE kind=? AND canonical_id=? AND is_current=1`,
			source.Kind, source.CanonicalID); err != nil {
			return err
		}
	}
	hitID := sourceHitID(source)
	_, err = tx.ExecContext(ctx, `INSERT INTO search_documents(
		hit_id,kind,canonical_id,title,display_text,projected_title,normalized_text,source_revision,revision_time,
		table_id,record_id,field_id,document_id,mime_type,extension,size_bytes,status,
		is_current,metadata_json,open_target_json
	) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
	ON CONFLICT(hit_id) DO UPDATE SET
		title=excluded.title, display_text=excluded.display_text,
		projected_title=excluded.projected_title, normalized_text=excluded.normalized_text,
		revision_time=excluded.revision_time, table_id=excluded.table_id,
		record_id=excluded.record_id, field_id=excluded.field_id,
		document_id=excluded.document_id, mime_type=excluded.mime_type,
		extension=excluded.extension, size_bytes=excluded.size_bytes,
		status=excluded.status, is_current=excluded.is_current,
		metadata_json=excluded.metadata_json,
		open_target_json=excluded.open_target_json`,
		hitID, source.Kind, source.CanonicalID, source.Title, source.Body,
		projectSearchText(source.Title), projectSearchText(source.Title+"\n"+source.Body), source.SourceRevision,
		source.RevisionTime, source.TableID, source.RecordID, source.FieldID,
		source.DocumentID, source.MIMEType, source.Extension, source.SizeBytes,
		source.Status, boolInt(source.Current), string(metadata), string(openTarget))
	return err
}

func sourceHitID(source SourceDocument) string {
	return source.Kind + ":" + source.CanonicalID + ":" + source.SourceRevision
}

// Rebuild replaces the complete derived corpus in one WAL transaction. Active
// readers retain the previous generation until verification and commit finish;
// cancellation or failure rolls the staging writes back.
func (engine *Engine) Rebuild(ctx context.Context, sources []SourceDocument) error {
	return engine.RebuildWithProgress(ctx, sources, nil)
}

func (engine *Engine) RebuildWithProgress(
	ctx context.Context,
	sources []SourceDocument,
	progress func(processed, total int),
) error {
	return engine.rebuildWithProgress(ctx, sources, nil, progress)
}

// RebuildProjection atomically promotes the rebuilt corpus and its source
// checkpoint. A crash or cancellation therefore exposes either the previous
// complete generation/checkpoint pair or the next complete pair, never a
// mixed state.
func (engine *Engine) RebuildProjection(
	ctx context.Context,
	sources []SourceDocument,
	checkpoint ProjectionCheckpoint,
	progress func(processed, total int),
) error {
	if checkpoint.BusinessOutboxRowID < 0 {
		return errors.New("workspace_search.checkpoint_invalid")
	}
	return engine.rebuildWithProgress(ctx, sources, &checkpoint, progress)
}

func (engine *Engine) rebuildWithProgress(
	ctx context.Context,
	sources []SourceDocument,
	checkpoint *ProjectionCheckpoint,
	progress func(processed, total int),
) error {
	engine.operations.RLock()
	defer engine.operations.RUnlock()
	engine.writes.Lock()
	defer engine.writes.Unlock()
	tx, err := engine.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `DELETE FROM search_documents`); err != nil {
		return err
	}
	for index, source := range sources {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := insertSource(ctx, tx, source); err != nil {
			return err
		}
		if progress != nil && ((index+1)%100 == 0 || index+1 == len(sources)) {
			progress(index+1, len(sources))
		}
	}
	for _, table := range []string{"search_terms", "search_cjk3"} {
		if _, err := tx.ExecContext(
			ctx,
			`INSERT INTO `+table+`(`+table+`) VALUES('optimize')`,
		); err != nil {
			return fmt.Errorf("optimize %s: %w", table, err)
		}
	}
	if err := verifyAndPromote(ctx, tx, checkpoint); err != nil {
		return err
	}
	if err := setRebuildRequired(ctx, tx, false); err != nil {
		return err
	}
	return tx.Commit()
}

// ApplyProjectionChanges idempotently replaces only affected business rows
// and file documents, then advances the durable source checkpoint in the same
// transaction. Deleted sources are represented by an affected key with no
// replacement document.
func (engine *Engine) ApplyProjectionChanges(
	ctx context.Context,
	baseGeneration int64,
	changes ProjectionChanges,
	checkpoint ProjectionCheckpoint,
) error {
	if checkpoint.BusinessOutboxRowID < 0 {
		return errors.New("workspace_search.checkpoint_invalid")
	}
	engine.operations.RLock()
	defer engine.operations.RUnlock()
	engine.writes.Lock()
	defer engine.writes.Unlock()
	tx, err := engine.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Another publisher could commit while files were being extracted. Do not
	// replace its rows or move its checkpoint backwards with a late resolution.
	generation, rebuildRequired, err := readIndexState(ctx, tx)
	if err != nil {
		return err
	}
	if generation != baseGeneration || rebuildRequired {
		return ErrProjectionSuperseded
	}
	for _, key := range changes.Records {
		if strings.TrimSpace(key.TableID) == "" || strings.TrimSpace(key.RecordID) == "" {
			return errors.New("workspace_search.projection_key_invalid")
		}
		if _, err := tx.ExecContext(ctx, `
			DELETE FROM search_documents
			WHERE kind IN ('record','attachment') AND table_id=? AND record_id=?`,
			key.TableID, key.RecordID,
		); err != nil {
			return err
		}
	}
	for _, documentID := range changes.Documents {
		if strings.TrimSpace(documentID) == "" {
			return errors.New("workspace_search.projection_key_invalid")
		}
		if _, err := tx.ExecContext(ctx,
			`DELETE FROM search_documents WHERE kind='file' AND document_id=?`,
			documentID,
		); err != nil {
			return err
		}
	}
	for _, source := range changes.Sources {
		if err := insertSource(ctx, tx, source); err != nil {
			return err
		}
	}
	if err := verifyAndPromote(ctx, tx, &checkpoint); err != nil {
		return err
	}
	return tx.Commit()
}

func verifyAndPromote(ctx context.Context, tx *sql.Tx, checkpoint *ProjectionCheckpoint) error {
	for _, table := range []string{"search_terms", "search_cjk3"} {
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO `+table+`(`+table+`) VALUES('integrity-check')`,
		); err != nil {
			return fmt.Errorf("verify %s: %w", table, err)
		}
	}
	if err := bumpGeneration(ctx, tx); err != nil {
		return err
	}
	if checkpoint != nil {
		return setProjectionCheckpoint(ctx, tx, *checkpoint)
	}
	return nil
}

func (engine *Engine) CurrentFileProjectionStates(
	ctx context.Context,
) (map[string]FileProjectionState, error) {
	engine.operations.RLock()
	defer engine.operations.RUnlock()
	rows, err := engine.db.QueryContext(ctx, `
		SELECT document_id, source_revision, title, metadata_json,
		       COALESCE(mime_type, ''), COALESCE(extension, ''),
		       COALESCE(size_bytes, 0), status
		FROM search_documents
		WHERE kind='file' AND is_current=1 AND document_id IS NOT NULL`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := map[string]FileProjectionState{}
	for rows.Next() {
		var documentID, metadataRaw string
		var state FileProjectionState
		if err := rows.Scan(
			&documentID,
			&state.SourceRevision,
			&state.Title,
			&metadataRaw,
			&state.MIMEType,
			&state.Extension,
			&state.SizeBytes,
			&state.Status,
		); err != nil {
			return nil, err
		}
		var metadata []contracts.SearchMetadataItem
		if err := json.Unmarshal([]byte(metadataRaw), &metadata); err != nil {
			return nil, errors.New("workspace_search.index_corrupt")
		}
		for _, item := range metadata {
			switch item.Key {
			case "relativePath":
				state.RelativePath, _ = item.Value.(string)
			case "documentStatus":
				state.DocumentStatus, _ = item.Value.(string)
			}
		}
		result[documentID] = state
	}
	return result, rows.Err()
}

func (engine *Engine) ProjectionCheckpoint(
	ctx context.Context,
) (ProjectionCheckpoint, error) {
	snapshot, err := engine.ProjectionSnapshot(ctx)
	return snapshot.Checkpoint, err
}

// The idle worker only needs the markers. Avoid counting every document and
// mixing tails from multiple generations across separate reads.
func (engine *Engine) ProjectionSnapshot(ctx context.Context) (ProjectionSnapshot, error) {
	engine.operations.RLock()
	defer engine.operations.RUnlock()
	var state ProjectionSnapshot
	var marker, business, file, mutation string
	err := engine.db.QueryRowContext(ctx, indexStateSQL+`,
		(SELECT value FROM search_meta WHERE key='business_outbox_rowid'),
		(SELECT value FROM search_meta WHERE key='file_head_revision'),
		(SELECT value FROM search_meta WHERE key='mutation_revision')`).Scan(
		&state.Generation, &marker, &business, &file, &mutation,
	)
	if err != nil {
		return ProjectionSnapshot{}, err
	}
	rowID, rowErr := strconv.ParseInt(business, 10, 64)
	fileHead, fileErr := strconv.ParseUint(file, 10, 64)
	mutationRevision, mutationErr := strconv.ParseUint(mutation, 10, 64)
	if rowErr != nil || rowID < 0 || fileErr != nil || mutationErr != nil {
		return ProjectionSnapshot{}, errors.New("workspace_search.checkpoint_corrupt")
	}
	state.Checkpoint = ProjectionCheckpoint{
		BusinessOutboxRowID: rowID, FileHeadRevision: fileHead, MutationRevision: mutationRevision,
	}
	state.RebuildRequired, err = parseIndexState(state.Generation, marker)
	return state, err
}

func setProjectionCheckpoint(
	ctx context.Context,
	tx *sql.Tx,
	checkpoint ProjectionCheckpoint,
) error {
	values := []struct {
		key   string
		value any
	}{
		{"business_outbox_rowid", checkpoint.BusinessOutboxRowID},
		{"file_head_revision", checkpoint.FileHeadRevision},
		{"mutation_revision", checkpoint.MutationRevision},
	}
	for _, item := range values {
		if _, err := tx.ExecContext(
			ctx,
			`INSERT INTO search_meta(key,value) VALUES(?,?)
			 ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
			item.key,
			fmt.Sprint(item.value),
		); err != nil {
			return err
		}
	}
	return nil
}

const indexStateSQL = `SELECT
	(SELECT value FROM search_meta WHERE key='generation'),
	(SELECT value FROM search_meta WHERE key='rebuild_required')`

// Read both markers in the same WAL snapshot as the documents they describe.
// A concurrent promotion must never give a new page an old cursor generation.
func readIndexState(ctx context.Context, tx *sql.Tx) (int64, bool, error) {
	var generation int64
	var marker string
	err := tx.QueryRowContext(ctx, indexStateSQL).Scan(&generation, &marker)
	if err != nil {
		return 0, false, err
	}
	required, err := parseIndexState(generation, marker)
	return generation, required, err
}

func parseIndexState(generation int64, marker string) (bool, error) {
	if generation < 0 {
		return false, errors.New("workspace_search.generation_corrupt")
	}
	if marker != "0" && marker != "1" {
		return false, errors.New("workspace_search.rebuild_state_corrupt")
	}
	return marker == "1", nil
}

func setRebuildRequired(ctx context.Context, tx *sql.Tx, required bool) error {
	value := "0"
	if required {
		value = "1"
	}
	_, err := tx.ExecContext(
		ctx,
		`INSERT INTO search_meta(key,value) VALUES('rebuild_required',?)
		 ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
		value,
	)
	return err
}

func (engine *Engine) Status(ctx context.Context) (contracts.SearchStatus, error) {
	engine.operations.RLock()
	defer engine.operations.RUnlock()
	tx, err := engine.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return contracts.SearchStatus{}, err
	}
	defer tx.Rollback()
	generation, rebuildRequired, err := readIndexState(ctx, tx)
	if err != nil {
		return contracts.SearchStatus{}, err
	}
	var total int64
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM search_documents`).Scan(&total); err != nil {
		return contracts.SearchStatus{}, err
	}
	if rebuildRequired {
		code := RestoreRebuildRequiredCode
		return contracts.SearchStatus{
			State: "degraded", Generation: generation, Processed: total,
			Total: &total, ErrorCode: &code,
		}, nil
	}
	state := "ready"
	if generation == 0 && total == 0 {
		state = "idle"
	}
	return contracts.SearchStatus{
		State: state, Generation: generation, Processed: total, Total: &total,
	}, nil
}

func (engine *Engine) Tombstone(
	ctx context.Context, kind, canonicalID, sourceRevision, revisionTime string,
) error {
	openTarget := contracts.SearchOpenTarget{Kind: kind}
	return engine.Upsert(ctx, SourceDocument{
		Kind: kind, CanonicalID: canonicalID, Title: canonicalID,
		SourceRevision: sourceRevision, RevisionTime: revisionTime,
		Status: "deleted", Current: true, OpenTarget: openTarget,
	})
}

// Invalidate removes every derived row and advances generation atomically.
// Restore callers use it before background work resumes, so no SearchHit from
// the pre-restore authority can be opened against the restored workspace.
func (engine *Engine) Invalidate(ctx context.Context) error {
	engine.operations.RLock()
	defer engine.operations.RUnlock()
	engine.writes.Lock()
	defer engine.writes.Unlock()
	tx, err := engine.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `DELETE FROM search_documents`); err != nil {
		return err
	}
	if err := bumpGeneration(ctx, tx); err != nil {
		return err
	}
	if err := setProjectionCheckpoint(ctx, tx, ProjectionCheckpoint{}); err != nil {
		return err
	}
	if err := setRebuildRequired(ctx, tx, true); err != nil {
		return err
	}
	return tx.Commit()
}

func (engine *Engine) Query(
	ctx context.Context, request contracts.SearchRequest,
) (Result, error) {
	if err := validateRequest(request); err != nil {
		return Result{}, err
	}
	engine.operations.RLock()
	defer engine.operations.RUnlock()
	tx, err := engine.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return Result{}, err
	}
	defer tx.Rollback()
	generation, rebuildRequired, err := readIndexState(ctx, tx)
	if err != nil {
		return Result{}, err
	}
	if rebuildRequired {
		return Result{}, &Error{Code: RestoreRebuildRequiredCode}
	}
	offset := 0
	var fingerprint string
	if request.Cursor != nil {
		cursor, err := decodeCursor(*request.Cursor)
		fingerprint = requestFingerprint(request)
		if err != nil || cursor.Generation != generation || cursor.Fingerprint != fingerprint {
			return Result{}, &Error{Code: "workspace_search.cursor_stale", Path: "cursor"}
		}
		offset = cursor.Offset
	}
	term := strings.TrimSpace(request.Query)
	normalized := Normalize(term)
	projected := projectSearchText(term)
	from, scoreExpression, matchWhere, args := searchPlan(projected, normalized)
	where := []string{matchWhere}
	if request.Scope == "current" {
		where = append(where, "d.is_current=1", "d.status<>'deleted'")
	}
	filterSQL, filterArgs, err := compileFilters(request)
	if err != nil {
		return Result{}, err
	}
	if filterSQL != "" {
		where = append(where, filterSQL)
		args = append(args, filterArgs...)
	}
	order := compileSort(request.Sorts, scoreExpression)
	query := `SELECT d.hit_id,d.kind,d.canonical_id,d.title,d.display_text,d.source_revision,
		d.revision_time,d.metadata_json,d.open_target_json,` + scoreExpression + ` AS score
		FROM ` + from + ` JOIN search_documents d ON d.rowid=f.rowid
		WHERE ` + strings.Join(where, " AND ") + ` ORDER BY ` + order + ` LIMIT ? OFFSET ?`
	args = append(args, request.Limit+1, offset)
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return Result{}, fmt.Errorf("query workspace search: %w", err)
	}
	defer rows.Close()
	hits := make([]contracts.SearchHit, 0, request.Limit)
	var next *string
	for rows.Next() {
		if int64(len(hits)) == request.Limit {
			if fingerprint == "" {
				fingerprint = requestFingerprint(request)
			}
			value := encodeCursor(searchCursor{
				Generation: generation, Fingerprint: fingerprint,
				Offset: offset + len(hits),
			})
			next = &value
			break
		}
		var hit contracts.SearchHit
		var displayText, metadataRaw, openTargetRaw string
		if err := rows.Scan(
			&hit.HitId, &hit.Kind, &hit.CanonicalId, &hit.Title,
			&displayText, &hit.SourceRevision, &hit.RevisionTime, &metadataRaw,
			&openTargetRaw, &hit.Score,
		); err != nil {
			return Result{}, err
		}
		hit.ContractVersion = ContractVersion
		if err := json.Unmarshal([]byte(metadataRaw), &hit.Metadata); err != nil {
			return Result{}, err
		}
		if err := json.Unmarshal([]byte(openTargetRaw), &hit.OpenTarget); err != nil {
			return Result{}, err
		}
		if snippet := makeSnippet(hit.Title, displayText, normalized); snippet != "" {
			hit.Snippet = &snippet
		}
		hit.Highlights = []string{normalized}
		hits = append(hits, hit)
	}
	if err := rows.Err(); err != nil {
		return Result{}, err
	}
	return Result{Hits: hits, NextCursor: next, Generation: generation}, nil
}

func searchPlan(projected, normalized string) (string, string, string, []any) {
	if hasCJK(normalized) {
		if utf8.RuneCountInString(normalized) >= 3 {
			return "search_cjk3 f", "-bm25(search_cjk3)",
				"search_cjk3 MATCH ?", []any{quoteFTS(projected)}
		}
		return "search_terms f", "0.0", "d.normalized_text LIKE ? ESCAPE '\\'",
			[]any{"%" + escapeLike(projected) + "%"}
	}
	return "search_terms f", "-bm25(search_terms)",
		"search_terms MATCH ?", []any{quoteFTS(projected)}
}

// The projection writes UTC RFC3339Nano. Its optional fractional part sorts
// correctly only without the trailing Z (which sorts after a decimal point).
const revisionTimeColumn = "rtrim(d.revision_time, 'Z')"

func compileFilters(request contracts.SearchRequest) (string, []any, error) {
	parts := make([]string, 0, len(request.Filters))
	args := make([]any, 0, len(request.Filters))
	for index, filter := range request.Filters {
		value, valid := searchFilterValue(filter)
		if !valid {
			return "", nil, &Error{
				Code: "workspace_search.filter_invalid",
				Path: fmt.Sprintf("filters.%d", index),
			}
		}
		column := map[string]string{
			"kind": "d.kind", "tableId": "d.table_id", "fieldId": "d.field_id",
			"mimeType": "d.mime_type", "extension": "d.extension",
			"sizeBytes": "d.size_bytes", "revisionTime": revisionTimeColumn,
			"status": "d.status",
		}[filter.Field]
		if column == "" {
			return "", nil, &Error{Code: "workspace_search.filter_invalid", Path: fmt.Sprintf("filters.%d.field", index)}
		}
		op := map[string]string{
			"eq": "=", "ne": "!=", "gt": ">", "gte": ">=", "lt": "<",
			"lte": "<=", "before": "<", "after": ">",
		}[filter.Operator]
		if filter.Operator == "contains" {
			text, ok := value.(string)
			if !ok {
				return "", nil, &Error{Code: "workspace_search.filter_invalid", Path: fmt.Sprintf("filters.%d.value", index)}
			}
			parts = append(parts, column+" LIKE ? ESCAPE '\\'")
			args = append(args, "%"+escapeLike(text)+"%")
			continue
		}
		if op == "" {
			return "", nil, &Error{Code: "workspace_search.filter_invalid", Path: fmt.Sprintf("filters.%d.operator", index)}
		}
		parts = append(parts, column+" "+op+" ?")
		args = append(args, value)
	}
	if len(parts) == 0 {
		return "", nil, nil
	}
	joiner := " AND "
	if request.Logic == "or" {
		joiner = " OR "
	}
	return "(" + strings.Join(parts, joiner) + ")", args, nil
}

func searchFilterValue(filter contracts.SearchFilter) (any, bool) {
	switch filter.Field {
	case "kind":
		value, ok := filter.Value.(string)
		return value, ok && (filter.Operator == "eq" || filter.Operator == "ne") &&
			(value == "record" || value == "attachment" || value == "file")
	case "tableId", "fieldId", "mimeType", "extension", "status":
		value, ok := filter.Value.(string)
		if filter.Field == "extension" {
			value = strings.ToLower(strings.TrimLeft(strings.TrimSpace(value), "."))
		}
		return value, ok && strings.TrimSpace(value) != "" &&
			(filter.Operator == "eq" || filter.Operator == "ne" || filter.Operator == "contains")
	case "sizeBytes":
		value, ok := numericFilterValue(filter.Value)
		return filter.Value, ok && value >= 0 && (filter.Operator == "eq" || filter.Operator == "ne" ||
			filter.Operator == "gt" || filter.Operator == "gte" ||
			filter.Operator == "lt" || filter.Operator == "lte")
	case "revisionTime":
		value, _ := filter.Value.(string)
		instant, err := time.Parse(time.RFC3339Nano, value)
		if err != nil {
			return nil, false
		}
		return strings.TrimSuffix(instant.UTC().Format(time.RFC3339Nano), "Z"),
			filter.Operator == "eq" || filter.Operator == "ne" ||
				filter.Operator == "gt" || filter.Operator == "gte" ||
				filter.Operator == "lt" || filter.Operator == "lte" ||
				filter.Operator == "before" || filter.Operator == "after"
	default:
		return nil, false
	}
}

func numericFilterValue(value any) (float64, bool) {
	switch typed := value.(type) {
	case int:
		return float64(typed), true
	case int64:
		return float64(typed), true
	case uint64:
		return float64(typed), true
	case float64:
		return typed, true
	default:
		return 0, false
	}
}

func compileSort(sorts []contracts.SearchSort, score string) string {
	parts := make([]string, 0, len(sorts)+1)
	for _, sort := range sorts {
		column := map[string]string{
			"score": score, "revisionTime": revisionTimeColumn,
			"title": "d.title", "sizeBytes": "d.size_bytes",
		}[sort.Field]
		direction := "ASC"
		if sort.Direction == "desc" {
			direction = "DESC"
		}
		parts = append(parts, column+" "+direction)
	}
	if len(parts) == 0 {
		parts = append(parts, score+" DESC")
	}
	parts = append(parts, "d.hit_id ASC")
	return strings.Join(parts, ",")
}

func validateSource(source SourceDocument) error {
	if source.Kind != "record" && source.Kind != "attachment" && source.Kind != "file" {
		return &Error{Code: "workspace_search.source_invalid", Path: "kind"}
	}
	if source.CanonicalID == "" || source.SourceRevision == "" || source.RevisionTime == "" {
		return &Error{Code: "workspace_search.source_invalid", Path: "identity"}
	}
	return nil
}

func validateRequest(request contracts.SearchRequest) error {
	if request.ContractVersion != ContractVersion || strings.TrimSpace(request.Query) == "" {
		return &Error{Code: "workspace_search.request_invalid", Path: "query"}
	}
	if request.Logic != "and" && request.Logic != "or" {
		return &Error{Code: "workspace_search.request_invalid", Path: "logic"}
	}
	if request.Scope != "current" && request.Scope != "history" {
		return &Error{Code: "workspace_search.request_invalid", Path: "scope"}
	}
	if request.Limit < 1 || request.Limit > 200 || len(request.Filters) > 20 || len(request.Sorts) > 3 {
		return &Error{Code: "workspace_search.request_invalid", Path: "limit"}
	}
	for index, sort := range request.Sorts {
		if sort.Direction != "asc" && sort.Direction != "desc" {
			return &Error{Code: "workspace_search.sort_invalid", Path: fmt.Sprintf("sorts.%d.direction", index)}
		}
		if sort.Field != "score" && sort.Field != "revisionTime" && sort.Field != "title" && sort.Field != "sizeBytes" {
			return &Error{Code: "workspace_search.sort_invalid", Path: fmt.Sprintf("sorts.%d.field", index)}
		}
	}
	return nil
}

func bumpGeneration(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx,
		`UPDATE search_meta SET value=CAST(value AS INTEGER)+1 WHERE key='generation'`)
	return err
}

type searchCursor struct {
	Generation  int64  `json:"generation"`
	Fingerprint string `json:"fingerprint"`
	Offset      int    `json:"offset"`
}

func encodeCursor(cursor searchCursor) string {
	payload, _ := json.Marshal(cursor)
	checksum := sha256.Sum256(payload)
	envelope := append(payload, checksum[:]...)
	return base64.RawURLEncoding.EncodeToString(envelope)
}

func decodeCursor(value string) (searchCursor, error) {
	wire, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil || len(wire) <= sha256.Size {
		return searchCursor{}, errors.New("invalid cursor")
	}
	payload, supplied := wire[:len(wire)-sha256.Size], wire[len(wire)-sha256.Size:]
	checksum := sha256.Sum256(payload)
	if !equalBytes(supplied, checksum[:]) {
		return searchCursor{}, errors.New("invalid cursor checksum")
	}
	var cursor searchCursor
	err = json.Unmarshal(payload, &cursor)
	return cursor, err
}

func requestFingerprint(request contracts.SearchRequest) string {
	request.Cursor = nil
	payload, _ := json.Marshal(request)
	digest := sha256.Sum256(payload)
	return hex.EncodeToString(digest[:])
}

func quoteFTS(value string) string { return `"` + strings.ReplaceAll(value, `"`, `""`) + `"` }
func escapeLike(value string) string {
	value = strings.ReplaceAll(value, `\`, `\\`)
	value = strings.ReplaceAll(value, `%`, `\%`)
	return strings.ReplaceAll(value, `_`, `\_`)
}
func hasCJK(value string) bool {
	for _, r := range value {
		if unicode.Is(unicode.Han, r) || unicode.Is(unicode.Hiragana, r) ||
			unicode.Is(unicode.Katakana, r) || unicode.Is(unicode.Hangul, r) {
			return true
		}
	}
	return false
}
func boolInt(value bool) int {
	if value {
		return 1
	}
	return 0
}
func equalBytes(left, right []byte) bool {
	if len(left) != len(right) {
		return false
	}
	var result byte
	for index := range left {
		result |= left[index] ^ right[index]
	}
	return result == 0
}
