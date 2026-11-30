package pluginstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"strings"

	"github.com/pocketbase/pocketbase/tools/types"
	"github.com/vibetable/vibetable/sidecar/internal/pluginmodel"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/transactionrules"
)

// RebindSnapshot runs only inside the private new-workspace import transaction.
// PocketBase row IDs, installation/setting revisions, audit sequences and
// business values stay stable. The catalog preservation counter observes the
// rebind through its normal trigger. No source path is opened here.
func RebindSnapshot(ctx context.Context, tx *sql.Tx, from, to string) error {
	source, target := New(nil, from), New(nil, to)
	var tables, collections int
	if err := tx.QueryRowContext(ctx, `SELECT
		(SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('vibetable_plugin_records','vibetable_plugin_import_markers')),
		(SELECT count(*) FROM _collections WHERE type='base' AND name IN ('vibetable_plugin_records','vibetable_plugin_import_markers'))`).Scan(&tables, &collections); err != nil {
		return err
	}
	if tables == 0 && collections == 0 {
		var migrated bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM _migrations
			WHERE file='2026092601_plugin_shared_state.go')`).Scan(&migrated); err != nil {
			return err
		}
		if migrated {
			return errors.New("migrated plugin snapshot catalog is missing")
		}
		return nil // predates the plugin catalog
	}
	if tables != 2 || collections != 2 {
		return errors.New("incomplete plugin snapshot catalog")
	}
	if err := validateImportTriggers(ctx, tx); err != nil {
		return err
	}

	var marker, completedAt, path string
	var count int64
	var markers int
	err := tx.QueryRowContext(ctx, `SELECT source_key, completed_at, source_path, record_count, count(*) OVER()
		FROM vibetable_plugin_import_markers`).Scan(&marker, &completedAt, &path, &count, &markers)
	if errors.Is(err, sql.ErrNoRows) {
		var populated bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM vibetable_plugin_records)`).Scan(&populated); err != nil {
			return err
		}
		if !populated {
			return nil // startup can initialize this empty catalog
		}
		return errors.New("plugin snapshot has records without its source import marker")
	}
	if err != nil {
		return err
	}
	when, dateErr := types.ParseDateTime(completedAt)
	if markers != 1 || marker != source.ImportMarkerKey() || count < 0 || path == "" || dateErr != nil || when.IsZero() {
		return errors.New("invalid plugin snapshot import marker")
	}
	if err := source.validateImportCatalog(ctx, tx); err != nil {
		return err
	}

	// Current transaction rule registrations are workspace-bound. Previews
	// and receipts instead keep their source details for audit. Their event
	// type makes them ineligible for any target execution lookup.
	_, err = tx.ExecContext(ctx, `UPDATE vibetable_plugin_records SET project_key=?1, payload_json=json_set(
		CASE
		WHEN kind='installation' THEN json_set(payload_json,'$.sourceLocation','host-managed','$.developmentSourceLocation',NULL)
		WHEN kind='revision' THEN json_set(payload_json,'$.localPath','host-managed')
		WHEN kind='audit' AND json_extract(payload_json,'$.eventType')='transaction.rules'
			THEN json_set(payload_json,'$.details.workspaceId',?2)
		WHEN kind='audit' AND json_extract(payload_json,'$.eventType') IN ('transaction.preview','transaction.result','model.preview','action.started')
			THEN json_set(payload_json,'$.eventType','snapshot.history.' || json_extract(payload_json,'$.eventType'))
		ELSE payload_json END, '$.projectKey',?1)`, target.ProjectKey(), to)
	if err != nil {
		return err
	}
	if err := target.validateImportCatalog(ctx, tx); err != nil {
		return err
	}
	// The count/timestamp describe the original legacy import, not the
	// number of subsequent catalog writes. source_path is provenance only.
	result, err := tx.ExecContext(ctx, `UPDATE vibetable_plugin_import_markers SET source_key=? WHERE source_key=?`, target.ImportMarkerKey(), marker)
	if err != nil {
		return err
	}
	updated, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if updated != 1 {
		return errors.New("plugin snapshot import marker was not rebound")
	}
	return nil
}

// Only the migration-owned preservation counters may fire on these writes.
// Check the body too; the name alone does not identify what a trigger does.
func validateImportTriggers(ctx context.Context, tx *sql.Tx) error {
	rows, err := tx.QueryContext(ctx, `SELECT name, sql FROM sqlite_schema WHERE type='trigger' AND lower(tbl_name) IN
		('vibetable_plugin_records','vibetable_plugin_import_markers','vibetable_plugin_preservation_revision')`)
	if err != nil {
		return err
	}
	defer rows.Close()
	triggers := 0
	for rows.Next() {
		var name, statement string
		if err := rows.Scan(&name, &statement); err != nil {
			return err
		}
		op := strings.TrimPrefix(name, "plugin_preservation_")
		if op != "insert" && op != "update" && op != "delete" {
			return errors.New("unexpected plugin snapshot trigger")
		}
		expected := fmt.Sprintf("CREATE TRIGGER plugin_preservation_%s AFTER %s ON vibetable_plugin_records BEGIN UPDATE vibetable_plugin_preservation_revision SET revision = revision + 1 WHERE singleton = 1; END", op, strings.ToUpper(op))
		if strings.Join(strings.Fields(statement), " ") != expected {
			return errors.New("invalid plugin snapshot preservation trigger")
		}
		triggers++
	}
	if err := rows.Err(); err != nil {
		return err
	}
	var hasTable, wasMigrated bool
	if err := tx.QueryRowContext(ctx, `SELECT
		EXISTS(SELECT 1 FROM sqlite_schema WHERE name='vibetable_plugin_preservation_revision' AND type='table'),
		EXISTS(SELECT 1 FROM _migrations WHERE file='2026102001_plugin_preservation_revision.go')`).Scan(&hasTable, &wasMigrated); err != nil {
		return err
	}
	if !hasTable && !wasMigrated && triggers == 0 {
		return nil
	}
	if !hasTable || triggers != 3 {
		return errors.New("incomplete plugin snapshot preservation counter")
	}
	var counterValid bool
	if err := tx.QueryRowContext(ctx, `SELECT count(*)=1 AND min(singleton)=1 AND typeof(revision)='integer' AND revision>=0
		FROM vibetable_plugin_preservation_revision`).Scan(&counterValid); err != nil {
		return err
	}
	if !counterValid {
		return errors.New("invalid plugin snapshot preservation counter")
	}
	return nil
}

type importedInstallation struct {
	plugin   string
	revision int64
	model    *pluginmodel.Declaration
	current  *pluginmodel.State
}

// Rules are recorded after a model completes and survive uninstall. Walk
// newest first so each registration can be checked against the most recent
// completed binding that existed when it was configured.
type snapshotPluginHistory struct {
	installations map[string]*importedInstallation
	uninstalled   map[string]bool
	rules         map[string][]transactionrules.Registration
}

func (h snapshotPluginHistory) validOwner(id, plugin string) bool {
	if !preservationRecordIDPattern.MatchString(id) {
		return false
	}
	if owner := h.installations[id]; owner != nil {
		return owner.plugin == plugin
	}
	return h.uninstalled[plugin]
}

func (service *Service) validateImportCatalog(ctx context.Context, tx *sql.Tx) error {
	rows, err := tx.QueryContext(ctx, `SELECT id, kind, project_key, plugin_id, item_key, payload_json, seq FROM vibetable_plugin_records
		ORDER BY kind!='installation', kind, seq DESC`)
	if err != nil {
		return err
	}
	defer rows.Close()
	history := snapshotPluginHistory{
		installations: map[string]*importedInstallation{}, uninstalled: map[string]bool{},
		rules: map[string][]transactionrules.Registration{},
	}
	var priorKind string
	var priorSeq int64
	for rows.Next() {
		var id string
		var payload []byte
		var r record
		if err := rows.Scan(&id, &r.Kind, &r.ProjectKey, &r.PluginID, &r.ItemKey, &payload, &r.Seq); err != nil {
			return err
		}
		r.Payload = payload
		if !preservationRecordIDPattern.MatchString(id) || !jsontext.Value(r.Payload).IsValid() {
			return errors.New("invalid plugin snapshot identity or JSON")
		}
		if err := service.validateLegacyRow(r); err != nil {
			return err
		}
		if r.Kind == KindAudit || r.Kind == KindRevision {
			if r.Seq <= 0 || (r.Kind == priorKind && r.Seq == priorSeq) {
				return errors.New("invalid plugin snapshot sequence")
			}
		}
		priorKind, priorSeq = r.Kind, r.Seq
		switch r.Kind {
		case KindInstallation:
			var installation struct {
				InstallationID string
				Revision       int64
				Manifest       struct {
					Permissions struct{ Model *pluginmodel.Declaration }
				}
			}
			if err := json.Unmarshal(r.Payload, &installation); err != nil {
				return err
			}
			if installation.InstallationID != "" && installation.InstallationID != id {
				return rowIdentityInvalid(r)
			}
			history.installations[id] = &importedInstallation{plugin: r.PluginID, revision: installation.Revision, model: installation.Manifest.Permissions.Model}
		case KindAudit:
			if err := service.validateImportAudit(r, history); err != nil {
				return err
			}
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(history.rules) != 0 {
		return errors.New("plugin snapshot registration has no preceding completed model")
	}
	for _, installation := range history.installations {
		if installation.current == nil {
			continue
		}
		if err := validateSnapshotBindingTargets(ctx, tx, *installation.current); err != nil {
			return err
		}
	}
	return nil
}

func (service *Service) validateImportAudit(r record, history snapshotPluginHistory) error {
	var event struct {
		EventType string
		Details   json.RawMessage
	}
	if err := json.Unmarshal(r.Payload, &event); err != nil {
		return err
	}
	switch event.EventType {
	case "uninstall":
		// Newest-first audit order distinguishes a genuinely retired
		// installation's records from an unknown current installation.
		history.uninstalled[r.PluginID] = true
	case "model.progress", "model.preview":
		var state pluginmodel.State
		if err := json.Unmarshal(event.Details, &state); err != nil {
			return err
		}
		if err := validateImportedModel(state); err != nil {
			return err
		}
		if !history.validOwner(state.InstallationID, r.PluginID) {
			return rowIdentityInvalid(r)
		}
		if installation := history.installations[state.InstallationID]; installation != nil {
			if installation.plugin != r.PluginID || state.InstallationRevision > installation.revision {
				return rowIdentityInvalid(r)
			}
			if state.InstallationRevision == installation.revision && (installation.model == nil || !pluginmodel.Equal(state.Model, *installation.model)) {
				return rowIdentityInvalid(r)
			}
			if installation.current == nil && event.EventType == "model.progress" && state.Status == "completed" && state.InstallationRevision == installation.revision {
				installation.current = &state
			}
		}
		if event.EventType == "model.progress" && state.Status == "completed" {
			for _, rule := range history.rules[state.InstallationID] {
				if rule.Declaration.ModelID != state.Model.ModelID || rule.Declaration.ValidatePaths(&state.Model) != nil || !rule.MatchesBindings(state.Bindings) {
					return rowIdentityInvalid(r)
				}
			}
			delete(history.rules, state.InstallationID)
		}
	case "transaction.rules":
		var registration transactionrules.Registration
		if err := json.Unmarshal(event.Details, &registration); err != nil {
			return err
		}
		if registration.WorkspaceID != service.workspaceID || registration.PluginID != r.PluginID || !history.validOwner(registration.InstallationID, r.PluginID) || registration.Declaration.Validate() != nil {
			return rowIdentityInvalid(r)
		}
		if r.ItemKey != fmt.Sprintf("transaction:rules:%s:%s:%d", registration.InstallationID, registration.Declaration.ModelID, registration.Declaration.Version) {
			return rowIdentityInvalid(r)
		}
		history.rules[registration.InstallationID] = append(history.rules[registration.InstallationID], registration)
	case "transaction.preview":
		var details struct {
			Contract, WorkspaceID, InstallationID, RequestID, Status string
			Epoch                                                    uint64
			InstallationRevision                                     int64
			Model                                                    pluginmodel.State
		}
		if err := json.Unmarshal(event.Details, &details); err != nil {
			return err
		}
		if details.Contract != transactionrules.Contract || details.WorkspaceID != service.workspaceID || !history.validOwner(details.InstallationID, r.PluginID) || details.RequestID == "" || details.Epoch == 0 || details.Status != "prepared" {
			return rowIdentityInvalid(r)
		}
		if details.Model.InstallationID != details.InstallationID || details.Model.InstallationRevision != details.InstallationRevision || details.Model.Status != "completed" || validateImportedModel(details.Model) != nil {
			return rowIdentityInvalid(r)
		}
	case "transaction.result":
		var result TransactionResult
		if err := json.Unmarshal(event.Details, &result); err != nil {
			return err
		}
		if !history.validOwner(result.InstallationID, r.PluginID) || result.RequestID == "" || r.ItemKey != "transaction:result:"+result.RequestID || !result.ValidFor(service.workspaceID, result.InstallationID, result.RequestID) {
			return rowIdentityInvalid(r)
		}
	}
	return nil
}

func validateImportedModel(state pluginmodel.State) error {
	invalid := errors.New("invalid plugin snapshot model progress")
	if state.Contract != pluginmodel.Contract || state.RequestID == "" || state.InstallationID == "" || state.InstallationRevision < 1 || state.Model.Validate() != nil || state.Completed < 0 || state.Total < state.Completed || state.Bindings == nil || state.Revisions == nil {
		return invalid
	}
	switch state.Status {
	case "pending", "partial", "failed":
	case "completed":
		if state.Completed != state.Total {
			return invalid
		}
	default:
		return invalid
	}
	if len(state.Bindings) != len(state.Model.Entities) {
		return invalid
	}
	tables := map[string]bool{}
	for _, entity := range state.Model.Entities {
		b := state.Bindings[entity.Key]
		if b.TableID == "" || tables[b.TableID] || b.Fields == nil {
			return invalid
		}
		tables[b.TableID] = true
		seen := map[string]bool{}
		for _, field := range entity.Fields {
			id, ok := b.Fields[field.Key]
			if !ok && state.Status != "completed" {
				continue
			}
			if id == "" || seen[id] {
				return invalid
			}
			seen[id] = true
		}
		if len(seen) != len(b.Fields) || (state.Status == "completed" && state.Revisions[b.TableID] == "") {
			return invalid
		}
	}
	for id, revision := range state.Revisions {
		if _, err := v2.ParseSchemaRevision(revision); !tables[id] || err != nil {
			return invalid
		}
	}
	return nil
}

// Only the newest completed binding of the current installation grants access.
// Older completed bindings may legitimately predate a model repair.
func validateSnapshotBindingTargets(ctx context.Context, tx *sql.Tx, state pluginmodel.State) error {
	for _, binding := range state.Bindings {
		rows, err := tx.QueryContext(ctx, `SELECT f.field_id FROM vibetable_tables t
			JOIN _collections c ON c.id=t.collection_id AND c.name=t.physical_name AND c.type='base'
			JOIN vibetable_fields f ON f.table_id=t.table_id
			JOIN pragma_table_info(t.physical_name) p ON p.name=f.physical_name
			WHERE t.table_id=? AND t.kind='base'`, binding.TableID)
		if err != nil {
			return err
		}
		fields := map[string]bool{}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			fields[id] = true
		}
		if err := errors.Join(rows.Err(), rows.Close()); err != nil {
			return err
		}
		for _, id := range binding.Fields {
			if !fields[id] {
				return errors.New("plugin snapshot model field is missing from its bound table")
			}
		}
	}
	return nil
}
