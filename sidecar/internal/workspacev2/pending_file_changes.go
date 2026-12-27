package workspacev2

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
)

type pendingFileChange struct {
	ChangeID             string   `json:"changeId"`
	RelativePath         string   `json:"relativePath"`
	Missing              bool     `json:"missing"`
	ObservedHash         string   `json:"observedHash"`
	ObservedSize         int64    `json:"observedSize"`
	Reason               string   `json:"reason"`
	CandidateDocumentIDs []string `json:"candidateDocumentIds"`
	CreatedAt            string   `json:"createdAt"`
	UpdatedAt            string   `json:"updatedAt"`
}

func (store *stateStore) pendingChangeIDs(ctx context.Context) (map[string]string, error) {
	rows, err := store.db.QueryContext(ctx, "SELECT relative_path, change_id FROM pending_file_changes")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := make(map[string]string)
	for rows.Next() {
		var path, id string
		if err := rows.Scan(&path, &id); err != nil {
			return nil, err
		}
		result[path] = id
	}
	return result, rows.Err()
}

func (store *stateStore) upsertPendingFileChange(
	ctx context.Context,
	event filehistory.WatchEvent,
) error {
	if event.Confirmation == nil || event.Path == "" ||
		event.ObservedSize < 0 {
		return errors.New("file_history.pending_change_invalid")
	}
	candidates, err := json.Marshal(
		event.Confirmation.CandidateDocumentIDs,
	)
	if err != nil {
		return err
	}
	// A decision identifies one observation, not a permanent slot at this
	// path. A repeat scan of the same observation keeps its ID and timestamps.
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err = store.db.ExecContext(ctx, `
		INSERT INTO pending_file_changes (
			change_id, relative_path, missing, observed_hash, observed_size,
			reason, candidate_document_ids_json, created_at, updated_at
		)
		SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
		WHERE COALESCE((
			SELECT change_id FROM pending_file_changes WHERE relative_path = ?
		), '') = ?
		ON CONFLICT(relative_path) DO UPDATE SET
			change_id = excluded.change_id,
			created_at = excluded.created_at,
			missing = excluded.missing,
			observed_hash = excluded.observed_hash,
			observed_size = excluded.observed_size,
			reason = excluded.reason,
			candidate_document_ids_json =
				excluded.candidate_document_ids_json,
			updated_at = excluded.updated_at
		WHERE missing <> excluded.missing
		   OR observed_hash <> excluded.observed_hash
		   OR observed_size <> excluded.observed_size
		   OR reason <> excluded.reason
		   OR candidate_document_ids_json <> excluded.candidate_document_ids_json`,
		uuid.NewString(),
		event.Path,
		event.Missing,
		event.ObservedContentHash,
		event.ObservedSize,
		event.Confirmation.Reason,
		string(candidates),
		now,
		now,
		event.Path,
		event.PreviousChangeID,
	)
	return err
}

func (store *stateStore) listPendingFileChanges(
	ctx context.Context,
) ([]pendingFileChange, error) {
	rows, err := store.db.QueryContext(ctx, `
		SELECT change_id, relative_path, missing, observed_hash,
		       observed_size, reason, candidate_document_ids_json,
		       created_at, updated_at
		FROM pending_file_changes
		ORDER BY created_at, change_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []pendingFileChange
	for rows.Next() {
		var (
			item       pendingFileChange
			missing    int
			candidates string
		)
		if err := rows.Scan(
			&item.ChangeID,
			&item.RelativePath,
			&missing,
			&item.ObservedHash,
			&item.ObservedSize,
			&item.Reason,
			&candidates,
			&item.CreatedAt,
			&item.UpdatedAt,
		); err != nil {
			return nil, err
		}
		item.Missing = missing != 0
		if json.Unmarshal(
			[]byte(candidates),
			&item.CandidateDocumentIDs,
		) != nil {
			return nil, errors.New("file_history.pending_change_corrupt")
		}
		result = append(result, item)
	}
	return result, rows.Err()
}

func (store *stateStore) pendingFileChange(
	ctx context.Context,
	changeID string,
) (pendingFileChange, error) {
	var (
		item       pendingFileChange
		missing    int
		candidates string
	)
	err := store.db.QueryRowContext(ctx, `
		SELECT change_id, relative_path, missing, observed_hash,
		       observed_size, reason, candidate_document_ids_json,
		       created_at, updated_at
		FROM pending_file_changes WHERE change_id = ?`,
		changeID,
	).Scan(
		&item.ChangeID,
		&item.RelativePath,
		&missing,
		&item.ObservedHash,
		&item.ObservedSize,
		&item.Reason,
		&candidates,
		&item.CreatedAt,
		&item.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return pendingFileChange{}, errors.New(
			"file_history.pending_change_not_found",
		)
	}
	if err != nil {
		return pendingFileChange{}, err
	}
	item.Missing = missing != 0
	if json.Unmarshal(
		[]byte(candidates),
		&item.CandidateDocumentIDs,
	) != nil {
		return pendingFileChange{}, errors.New(
			"file_history.pending_change_corrupt",
		)
	}
	return item, nil
}

// A confirmation consumes a particular observation, not whatever is at
// the same path later. Reserve its deletion only while publishing the head.
// The workspace state and the history head live in separate databases.
// If the process stops between commits, the authoritative receipt lets
// cleanupAuthorityOperation finish the deletion by ID during replay.
type pendingChangePublication struct {
	store    *stateStore
	changeID string
	tx       *sql.Tx
}

func (p *pendingChangePublication) reserve(ctx context.Context) error {
	// Cancellation must not release a successful reservation between
	// the final file check and the head CAS. The handler owns rollback.
	tx, err := p.store.db.BeginTx(context.WithoutCancel(ctx), nil)
	if err != nil {
		return err
	}
	p.tx = tx
	return deletePendingChange(ctx, tx, p.changeID)
}

func (p *pendingChangePublication) rollback() {
	if p.tx != nil {
		_ = p.tx.Rollback()
	}
}

func (p *pendingChangePublication) commit() error {
	if p.tx == nil {
		return errors.New("file_history.pending_change_stale")
	}
	return p.tx.Commit()
}

type pendingChangeExecutor interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

func deletePendingChange(
	ctx context.Context,
	executor pendingChangeExecutor,
	changeID string,
) error {
	result, err := executor.ExecContext(
		ctx,
		`DELETE FROM pending_file_changes WHERE change_id = ?`,
		changeID,
	)
	if err != nil {
		return err
	}
	affected, err := result.RowsAffected()
	if err != nil || affected != 1 {
		return errors.Join(
			errors.New("file_history.pending_change_not_found"),
			err,
		)
	}
	return nil
}

func (store *stateStore) clearPendingFileChangePath(
	ctx context.Context,
	path string,
	changeID string,
) error {
	_, err := store.db.ExecContext(
		ctx,
		`DELETE FROM pending_file_changes WHERE relative_path = ? AND change_id = ?`,
		path,
		changeID,
	)
	return err
}
