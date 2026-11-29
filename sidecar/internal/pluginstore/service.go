// Package pluginstore owns the durable plugin shared catalog: installation
// identity with revision CAS, package revisions, private settings and the
// audit trail. Payloads are decoded, validated and re-stored as canonical
// JSON documents: the public wire contract (camelCase snapshot semantics
// produced by the previous owner) is preserved semantically, not
// byte-for-byte; only identity, ordering and CAS state are interpreted
// here. Public error shapes are mapped through PublicError to the frozen
// oracle contract.
package pluginstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/security"
	pbtypes "github.com/pocketbase/pocketbase/tools/types"
	mutationpkg "github.com/vibetable/vibetable/sidecar/internal/mutation"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

const (
	recordsCollection  = "vibetable_plugin_records"
	markersCollection  = "vibetable_plugin_import_markers"
	maxPayloadBytes    = 4 << 20
	listPageSize       = 1_000
	PluginCatalogTable = "plugin:catalog"
	// AuditSummaryPageSize is the fixed small page of plugin center audit
	// summaries. The page plus the byte budget below keeps every summary
	// response far below the 4 MiB Product envelope cap.
	AuditSummaryPageSize = 50
	// AuditSummaryPageBudgetBytes bounds the serialized events array of one
	// summary page, leaving framing margin for the JSON-RPC envelope.
	AuditSummaryPageBudgetBytes = 512 << 10
	// ConflictItemID projects the whole plugin shared catalog as one
	// synchronized workspace settings item, mirroring metadata namespaces.
	ConflictItemID = "plugin:shared-state"

	// WorkerRetiredReason is the stable #486 blocking reason marking
	// installed legacy Worker packages (manifest schema v1, pluginApi 1.x or
	// 2.x, including the pre-contract empty compatibility form) that can no
	// longer execute. Read projections surface it, enable/commit boundaries
	// derive it; stored payloads keep their original blockingReasons.
	WorkerRetiredReason = "plugin_worker_retired"

	// The post-#484 install contract: only schema v2 manifests declaring
	// pluginApi 3.x may commit, upgrade or roll back.
	nativeManifestSchema = "vibetable.plugin-manifest.v2"
	nativePluginAPI      = "3.x"
)

// NamespaceForCollection resolves the conflict-projection allowlist entry
// for the plugin shared-state collection. It does not authorize writes.
func NamespaceForCollection(collection string) (string, bool) {
	if collection == recordsCollection {
		return ConflictItemID, true
	}
	return "", false
}

// Kinds mirror the legacy four-kind plugin_records schema.
const (
	KindInstallation = "installation"
	KindRevision     = "revision"
	KindSetting      = "setting"
	KindAudit        = "audit"
)

type Error struct {
	Code    string         `json:"code"`
	Message string         `json:"message"`
	Details map[string]any `json:"details,omitempty"`
}

func (err *Error) Error() string { return err.Code + ": " + err.Message }

// workerRetiredRejection is the stable #486 commit-boundary rejection for
// legacy Worker packages: install, upgrade and rollback plans carrying a
// schema v1 manifest never execute or persist anything.
func workerRetiredRejection() *Error {
	return &Error{
		Code:    WorkerRetiredReason,
		Message: "legacy Worker plugin packages cannot be installed, upgraded or restored; migrate to " + nativeManifestSchema + " (pluginApi " + nativePluginAPI + ")",
		Details: map[string]any{"blockingReasons": []string{WorkerRetiredReason}},
	}
}

// manifestIsNative reports whether a decoded manifest is the post-#484
// install contract. Every other stored shape is legacy Worker state.
func manifestIsNative(value any) bool {
	manifest, ok := value.(map[string]any)
	if !ok {
		return false
	}
	if manifest["$schema"] != nativeManifestSchema {
		return false
	}
	compatibility, ok := manifest["compatibility"].(map[string]any)
	return ok && compatibility["pluginApi"] == nativePluginAPI
}

func payloadManifestIsNative(raw json.RawMessage) bool {
	object, err := decodePayload(raw)
	if err != nil {
		return false
	}
	return manifestIsNative(object["manifest"])
}

// projectWorkerRetirement returns the catalog read projection of one
// installation snapshot: legacy Worker installs gain the #486 retirement
// blocking reason so list/read views stay explicit about
// non-executability. The stored document itself is never rewritten;
// preservation streams keep the raw payload verbatim.
func projectWorkerRetirement(raw json.RawMessage) json.RawMessage {
	object, err := decodePayload(raw)
	if err != nil || manifestIsNative(object["manifest"]) {
		return raw
	}
	reasons, ok := object["blockingReasons"].([]any)
	if !ok {
		return raw
	}
	for _, reason := range reasons {
		if textValue(reason) == WorkerRetiredReason {
			return raw
		}
	}
	object["blockingReasons"] = append(reasons, any(WorkerRetiredReason))
	projected, err := json.Marshal(object)
	if err != nil {
		return raw
	}
	return projected
}

// effectiveBlockingReasons returns the stored blocking reasons plus the
// derived #486 retirement reason for legacy manifest snapshots. It guards
// enables without persisting anything.
func effectiveBlockingReasons(raw json.RawMessage) []string {
	blocking := jsonStrings(raw, "blockingReasons")
	if payloadManifestIsNative(raw) {
		return blocking
	}
	for _, reason := range blocking {
		if reason == WorkerRetiredReason {
			return blocking
		}
	}
	return append(blocking, WorkerRetiredReason)
}

func storageError() *Error {
	return &Error{Code: "plugin.storage_failed", Message: "plugin storage operation failed"}
}

func requestError(code, message string, details map[string]any) *Error {
	return &Error{Code: code, Message: message, Details: details}
}

func revisionConflict(kind string, expected, actual any) *Error {
	label := "plugin"
	if kind == KindSetting {
		label = "setting"
	}
	format := func(value any) any {
		if value == nil {
			return "None"
		}
		return value
	}
	return &Error{
		Code:    "plugin.revision_conflict",
		Message: fmt.Sprintf("%s revision mismatch: expected %v, found %v", label, format(expected), format(actual)),
		Details: map[string]any{"kind": kind, "expected": expected, "actual": actual},
	}
}

func notFound() *Error {
	return &Error{Code: "plugin.not_found", Message: "plugin is not installed"}
}

// Frozen public error codes from the Python catalog oracle. The internal
// store codes are never exposed directly on the public wire.
const (
	PublicCodeAlreadyInstalled = "plugin_already_installed"
	PublicCodeNotFound         = "plugin_not_found"
	PublicCodeBlocked          = "plugin_blocked"
)

// PublicErrorView is the public wire shape of one plugin shared-state
// error. Code is the frozen rpcErrorData.code; a store CAS conflict keeps
// Code empty and carries only the frozen conflict message. Details is an
// additive diagnostic channel (blockingReasons) and stays nil unless the
// frozen code has a structured payload.
type PublicErrorView struct {
	Code    string
	Message string
	Details map[string]any
}

// PublicError maps internal store errors to the frozen public contract.
// The second return is false for errors with no public equivalent (the
// caller must fail closed instead of inventing a code).
func PublicError(err error) (PublicErrorView, bool) {
	var storeErr *Error
	if !errors.As(err, &storeErr) {
		return PublicErrorView{}, false
	}
	switch storeErr.Code {
	case "plugin.already_installed":
		return PublicErrorView{Code: PublicCodeAlreadyInstalled, Message: "plugin is already installed"}, true
	case "plugin.not_found":
		return PublicErrorView{Code: PublicCodeNotFound, Message: "plugin is not installed"}, true
	case "plugin_blocked", WorkerRetiredReason:
		view := PublicErrorView{Code: PublicCodeBlocked, Message: "plugin has blocking reasons"}
		if reasons, ok := storeErr.Details["blockingReasons"]; ok {
			view.Details = map[string]any{"blockingReasons": reasons}
		}
		return view, true
	case "plugin.revision_conflict":
		// PluginStoreConflictError carries only the frozen message.
		return PublicErrorView{Code: "", Message: storeErr.Message}, true
	default:
		return PublicErrorView{}, false
	}
}

type Service struct {
	app         core.App
	workspaceID string
	now         func() time.Time
	newID       func() string
	onCommitted func()
}

// legacyImportVersion identifies the fixed legacy plugins.db schema (the
// four-kind plugin_records table) that ImportLegacySQLite understands.
const legacyImportVersion = "legacy-plugins-db-v1"

// New builds the workspace-scoped plugin shared catalog owner. The stable
// workspace UUID anchors import markers so relocating a workspace never
// changes migration identity; file paths are not identity.
func New(app core.App, workspaceID string, onCommitted ...func()) *Service {
	service := &Service{
		app:         app,
		workspaceID: workspaceID,
		now:         func() time.Time { return time.Now().UTC() },
		newID: func() string {
			return "evt_plugin_" + security.RandomString(12)
		},
	}
	if len(onCommitted) > 0 {
		service.onCommitted = onCommitted[0]
	}
	return service
}

// ProjectKey is the workspace's plugin project identity ("local:"+UUID).
func (service *Service) ProjectKey() string {
	return "local:" + strings.ToLower(strings.ReplaceAll(service.workspaceID, "-", ""))
}

// ImportMarkerKey is the stable import completion identity for this
// workspace and legacy schema version.
func (service *Service) ImportMarkerKey() string {
	return legacyImportVersion + ":" + strings.TrimPrefix(service.ProjectKey(), "local:")
}

// transact keeps the authoritative data, notification and recovery receipt
// inside the same PocketBase commit prepared by the workspace writer gate.
func (service *Service) transact(ctx context.Context, apply func(core.App) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	err := service.app.RunInTransaction(func(tx core.App) error {
		if err := apply(tx); err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		return writecoordinator.PersistPocketBaseReceipt(ctx, tx, service.now())
	})
	if err == nil && service.onCommitted != nil {
		service.onCommitted()
	}
	return err
}

func (service *Service) ValidateProject(projectKey string) error {
	if projectKey != service.ProjectKey() {
		return requestError("plugin.request_invalid", "project does not belong to this workspace", nil)
	}
	return nil
}

type record struct {
	Kind       string
	ProjectKey string
	PluginID   string
	ItemKey    string
	Payload    json.RawMessage
	Seq        int64
}

// ---- reads ----

func (service *Service) ListInstallations(
	ctx context.Context,
	projectKey string,
) ([]json.RawMessage, error) {
	rows, err := service.list(ctx, KindInstallation, projectKey, "")
	if err != nil {
		return nil, err
	}
	result := make([]json.RawMessage, 0, len(rows))
	for _, row := range rows {
		result = append(result, projectWorkerRetirement(row.Payload))
	}
	sort.Slice(result, func(i, j int) bool {
		return snapshotID(result[i]) < snapshotID(result[j])
	})
	return result, nil
}

func (service *Service) GetInstallation(
	ctx context.Context,
	projectKey string,
	pluginID string,
) (json.RawMessage, error) {
	rows, err := service.list(ctx, KindInstallation, projectKey, pluginID)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	return projectWorkerRetirement(rows[0].Payload), nil
}

func (service *Service) ListPackageRevisions(
	ctx context.Context,
	projectKey string,
	pluginID string,
) ([]json.RawMessage, error) {
	rows, err := service.list(ctx, KindRevision, projectKey, pluginID)
	if err != nil {
		return nil, err
	}
	result := make([]json.RawMessage, 0, len(rows))
	for _, row := range rows {
		result = append(result, row.Payload)
	}
	return result, nil
}

func (service *Service) IsPackageHashReferenced(ctx context.Context, packageHash string) (bool, error) {
	if packageHash == "" {
		return false, requestError("plugin.request_invalid", "packageHash is required", nil)
	}
	// Historical installation-only records can still use their retained package.
	// A revision's item key is its validated packageHash, independent of localPath.
	var referenced bool
	err := service.app.DB().NewQuery(
		"SELECT EXISTS(SELECT 1 FROM {{" + recordsCollection + "}} WHERE " +
			"(kind={:revision} AND item_key={:hash}) OR " +
			"(kind={:installation} AND json_extract(payload_json, '$.packageHash')={:hash}))",
	).Bind(dbx.Params{"revision": KindRevision, "installation": KindInstallation, "hash": packageHash}).
		WithContext(ctx).Row(&referenced)
	if err != nil {
		return false, storageError()
	}
	return referenced, nil
}

func (service *Service) GetPrivateSetting(
	ctx context.Context,
	projectKey string,
	pluginID string,
	settingKey string,
) (json.RawMessage, error) {
	rows, err := service.list(ctx, KindSetting, projectKey, pluginID)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		if row.ItemKey == settingKey {
			return row.Payload, nil
		}
	}
	return nil, nil
}

// GetAudit reads one immutable event without materializing the plugin's history.
func (service *Service) GetAudit(ctx context.Context, projectKey, pluginID, eventID string) (json.RawMessage, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := service.ValidateProject(projectKey); err != nil {
		return nil, err
	}
	if pluginID == "" || eventID == "" {
		return nil, requestError("plugin.request_invalid", "audit identity is required", nil)
	}
	stored, err := findRecord(service.app, KindAudit, projectKey, pluginID, eventID)
	if err != nil || stored == nil {
		return nil, err
	}
	row, err := recordFromStored(stored)
	if err != nil {
		return nil, err
	}
	if err := service.validateLegacyRow(row); err != nil {
		return nil, storageError()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return row.Payload, nil
}

func (service *Service) ListAudit(
	ctx context.Context,
	projectKey string,
	pluginID string,
) ([]json.RawMessage, error) {
	return service.listAudit(ctx, projectKey, pluginID)
}

func (service *Service) ListProjectAudit(
	ctx context.Context,
	projectKey string,
) ([]json.RawMessage, error) {
	return service.listAudit(ctx, projectKey, "")
}

func (service *Service) listAudit(
	ctx context.Context,
	projectKey string,
	pluginID string,
) ([]json.RawMessage, error) {
	rows, err := service.list(ctx, KindAudit, projectKey, pluginID)
	if err != nil {
		return nil, err
	}
	result := make([]json.RawMessage, 0, len(rows))
	for _, row := range rows {
		result = append(result, row.Payload)
	}
	return result, nil
}

// AuditSummaryPreviewRunes bounds every display metadata string of one
// summary item (eventType, outcome, runId, packageHash) to at most 512
// runes, including the single explicit "…" omission marker appended when the
// stored value is longer. eventId is never bounded by this projection: it is
// the storage item_key, capped at 512 by the existing shared-state
// migration, and stays complete so every event remains exactly identifiable.
const AuditSummaryPreviewRunes = 512

// AuditSummaryItemBudgetBytes is the construction bound of one fully bounded
// summary item: the four preview strings at the worst case of 512 control
// runes (six escaped bytes each), the complete escaped eventId, the
// normalized RFC3339 timestamp, the numeric, boolean and key punctuation.
// Every projected item therefore always fits any page budget at or above
// this ceiling, so a page never skips a record and never stalls without
// progress.
const AuditSummaryItemBudgetBytes = 24 << 10

// AuditSummaryItem is the bounded metadata projection of one immutable audit
// event for the plugin center. Only the fields the audit list renders cross
// this projection; the details document and every other payload field stay
// in storage and remain reachable through the frozen full-history reads.
// MetadataLimited is true exactly when at least one displayed value is a
// bounded preview or an old, write-accepted value the projection cannot
// represent (non-standard runId/durationMs types, sub-nanosecond timestamp
// fractions or incompatible datetime values); normal rows stay false.
// StartedAt is nullable when UTC normalization cannot fit the shared
// datetime range. Preservation retains the complete original document.
type AuditSummaryItem struct {
	EventID         string  `json:"eventId"`
	StartedAt       *string `json:"startedAt"`
	EventType       string  `json:"eventType"`
	Outcome         string  `json:"outcome"`
	RunID           *string `json:"runId"`
	PackageHash     string  `json:"packageHash"`
	DurationMs      *int64  `json:"durationMs"`
	MetadataLimited bool    `json:"metadataLimited"`
}

// ListAuditSummaryPage reads one bounded page of audit summary metadata in
// the stable (seq, id) keyset order. afterSeq <= 0 starts at the oldest
// event; otherwise the page continues strictly after that seq, so chained
// reads cover every event of the scope exactly once without duplicates or
// gaps. nextAfterSeq is the last returned item's seq (0 for an empty page)
// and hasMore reports whether at least one further event exists in scope.
// Unbounded legacy metadata never blocks the chain: every item is projected
// to a bounded preview first, so each serialized item always fits the byte
// budget and no stored record is skipped or able to strand the pages behind
// it. The stored payload itself is never rewritten.
func (service *Service) ListAuditSummaryPage(
	ctx context.Context,
	projectKey string,
	pluginID string,
	afterSeq int64,
	limit int,
	byteBudget int,
) ([]AuditSummaryItem, int64, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, 0, false, err
	}
	if err := service.ValidateProject(projectKey); err != nil {
		return nil, 0, false, err
	}
	// A budget below the construction bound of one bounded item could never
	// make progress; the caller misused the internal paging contract.
	if pluginID == "" || limit < 1 || byteBudget < AuditSummaryItemBudgetBytes {
		return nil, 0, false, requestError(
			"plugin.request_invalid", "audit summary page request is invalid", nil,
		)
	}
	collection, err := service.app.FindCollectionByNameOrId(recordsCollection)
	if err != nil {
		return nil, 0, false, storageError()
	}
	filter := "kind={:kind} && project_key={:project} && plugin_id={:plugin} && seq>{:after}"
	params := dbx.Params{"kind": KindAudit, "project": projectKey, "plugin": pluginID, "after": afterSeq}
	// Fetch one row beyond the fixed page: its presence is the only hasMore
	// signal, mirroring the keyset discipline of the query surfaces.
	page, pageErr := service.app.FindRecordsByFilter(
		collection, filter, "+seq, +id", limit+1, 0, params,
	)
	if pageErr != nil {
		return nil, 0, false, storageError()
	}
	items := make([]AuditSummaryItem, 0, len(page))
	budget := 2 // JSON array brackets.
	var lastSeq int64
	for _, stored := range page {
		if err := ctx.Err(); err != nil {
			return nil, 0, false, err
		}
		// The summary seam reads the original stored column text: the legacy
		// recordFromStored re-marshals with HTML escaping, so a legally stored
		// HTML-heavy payload would expand past the 4 MiB bound and strand the
		// pages behind it. Identity, validity and size are still checked the
		// same way before the projection; nothing else changes.
		row, decodeErr := recordFromStoredRaw(stored)
		if decodeErr != nil {
			return nil, 0, false, decodeErr
		}
		if err := service.validateLegacyRow(row); err != nil {
			return nil, 0, false, storageError()
		}
		item, projectErr := projectAuditSummaryItem(row.Payload)
		if projectErr != nil {
			return nil, 0, false, projectErr
		}
		// The budget counts serialized JSON bytes — escaping included — plus
		// the array separators, never the raw field lengths. Projections are
		// bounded before this point, so a single item always fits and the
		// page merely closes early when the accumulated bytes would overflow.
		encoded, err := json.Marshal(item)
		if err != nil {
			return nil, 0, false, storageError()
		}
		separator := 0
		if len(items) > 0 {
			separator = 1
		}
		if len(items) >= limit || budget+separator+len(encoded) > byteBudget {
			// The row beyond the fixed page or the byte budget closes the
			// page; it remains the next page's first event.
			return items, lastSeq, true, nil
		}
		items = append(items, item)
		budget += separator + len(encoded)
		lastSeq = row.Seq
	}
	hasMore := len(page) > limit
	return items, lastSeq, hasMore, nil
}

// auditSummaryProjection decodes one stored audit payload tolerantly. The
// frozen write validation (validateAuditPayload) guarantees the required
// text fields and the RFC3339 startedAt, but never type-checked the optional
// runId/durationMs: those decode as raw JSON and are projected below, so a
// legal legacy record can never fail the whole page.
type auditSummaryProjection struct {
	EventID     string          `json:"eventId"`
	StartedAt   string          `json:"startedAt"`
	EventType   string          `json:"eventType"`
	Outcome     string          `json:"outcome"`
	RunID       json.RawMessage `json:"runId"`
	PackageHash string          `json:"packageHash"`
	DurationMs  json.RawMessage `json:"durationMs"`
}

// projectAuditSummaryItem builds the bounded display projection of one
// stored audit payload. eventId stays the complete storage identity; every
// unbounded display string becomes a rune-safe preview with the explicit
// omission marker; startedAt is normalized under the existing RFC3339 time
// semantics (never cut into an invalid date); optional values the old writes
// accepted but the projection cannot represent safely become null. Any of
// those losses raises metadataLimited — normal rows stay false.
func projectAuditSummaryItem(payload json.RawMessage) (AuditSummaryItem, error) {
	var projection auditSummaryProjection
	if err := json.Unmarshal(payload, &projection); err != nil {
		return AuditSummaryItem{}, storageError()
	}
	if projection.EventID == "" || projection.StartedAt == "" ||
		projection.EventType == "" || projection.Outcome == "" {
		// Unreachable after validateLegacyRow; corrupt storage never fakes data.
		return AuditSummaryItem{}, storageError()
	}
	startedAt, err := auditStartedAtSummary(projection.StartedAt)
	if err != nil {
		return AuditSummaryItem{}, err
	}
	eventType, eventTypeLimited := auditSummaryPreview(projection.EventType)
	outcome, outcomeLimited := auditSummaryPreview(projection.Outcome)
	packageHash, packageHashLimited := auditSummaryPreview(projection.PackageHash)
	runID, runIDLimited := auditSummaryOptionalText(projection.RunID)
	duration, durationLimited := auditSummaryOptionalInt(projection.DurationMs)
	limited := startedAt.limited || eventTypeLimited || outcomeLimited ||
		packageHashLimited || runIDLimited || durationLimited
	return AuditSummaryItem{
		EventID:         projection.EventID,
		StartedAt:       startedAt.normalized,
		EventType:       eventType,
		Outcome:         outcome,
		RunID:           runID,
		PackageHash:     packageHash,
		DurationMs:      duration,
		MetadataLimited: limited,
	}, nil
}

// auditSummaryPreview bounds one display string to at most
// AuditSummaryPreviewRunes runes. The cut is rune-aligned (never splits a
// UTF-8 sequence) and appends the explicit "…" omission marker; the second
// return reports whether the value was truncated.
func auditSummaryPreview(value string) (string, bool) {
	if utf8.RuneCountInString(value) <= AuditSummaryPreviewRunes {
		return value, false
	}
	runes := []rune(value)
	return string(runes[:AuditSummaryPreviewRunes-1]) + "…", true
}

type auditSummaryTimestamp struct {
	normalized *string
	limited    bool
}

// Go's legacy parser accepts year zero and ±24h offsets that the datetime
// wire cannot represent. Normalize those to the same UTC instant; preserve
// an explicit unknown if the result still lies outside years 1..9999.
func auditStartedAtSummary(value string) (auditSummaryTimestamp, error) {
	parsed, err := time.Parse(time.RFC3339, value)
	if err != nil {
		// Unreachable after validateLegacyRow; corrupt storage never fakes data.
		return auditSummaryTimestamp{}, storageError()
	}
	limited := auditFractionPrecisionLost(value)
	if _, offsetSeconds := parsed.Zone(); parsed.Year() < 1 || offsetSeconds >= 24*60*60 || offsetSeconds <= -24*60*60 {
		parsed = parsed.UTC()
		limited = true
	}
	if year := parsed.Year(); year < 1 || year > 9999 {
		return auditSummaryTimestamp{normalized: nil, limited: true}, nil
	}
	normalized := parsed.Format(time.RFC3339Nano)
	return auditSummaryTimestamp{normalized: &normalized, limited: limited}, nil
}

// auditFractionPrecisionLost reports whether the fractional seconds of a
// RFC3339 string carry more than nine significant digits (trailing zeros do
// not count). Go accepts both '.' and ',' separators, so both count here:
// those nanosecond-overflow digits cannot survive the normalized projection.
func auditFractionPrecisionLost(value string) bool {
	dot := strings.LastIndexAny(value, ".,")
	if dot < 0 {
		return false
	}
	rest := value[dot+1:]
	// The fraction is the leading digit run; the timezone terminator is not
	// part of it.
	end := 0
	for end < len(rest) && rest[end] >= '0' && rest[end] <= '9' {
		end++
	}
	fraction := strings.TrimRight(rest[:end], "0")
	return len(fraction) > 9
}

// auditSummaryOptionalText projects one optional string field whose stored
// value the frozen write validation never type-checked: null or absence
// stays nil without a flag, a string gets the bounded preview, and any other
// legal legacy JSON value projects to null with the limited flag instead of
// failing the page.
func auditSummaryOptionalText(raw json.RawMessage) (*string, bool) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, false
	}
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, true
	}
	preview, limited := auditSummaryPreview(value)
	return &preview, limited
}

// auditSummaryOptionalInt projects one optional integer field the frozen
// write validation never type-checked: null or absence stays nil without a
// flag and an exact int64 JSON number is kept verbatim. Anything else the old
// writes could store (string — including numeric strings, float, exponent,
// out-of-range…) projects to null with the limited flag: the direct int64
// decode rejects exactly those, and a duration is never fabricated.
func auditSummaryOptionalInt(raw json.RawMessage) (*int64, bool) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, false
	}
	var value int64
	// The Web consumer needs a nonnegative, exactly representable JSON number.
	if err := json.Unmarshal(raw, &value); err != nil || value < 0 || value > 9007199254740991 {
		return nil, true
	}
	return &value, false
}

func (service *Service) list(
	ctx context.Context,
	kind string,
	projectKey string,
	pluginID string,
) ([]record, error) {
	if projectKey != "" {
		if err := service.ValidateProject(projectKey); err != nil {
			return nil, err
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	collection, err := service.app.FindCollectionByNameOrId(recordsCollection)
	if err != nil {
		return nil, storageError()
	}
	filter := "kind={:kind}"
	params := dbx.Params{"kind": kind}
	if projectKey != "" {
		filter += " && project_key={:project}"
		params["project"] = projectKey
	}
	if pluginID != "" {
		filter += " && plugin_id={:plugin}"
		params["plugin"] = pluginID
	}
	// Page until a short page so a list answer is always the complete set;
	// the previous owner had no record ceiling and partial reads are never
	// reported as complete.
	result := make([]record, 0)
	for offset := 0; ; offset += listPageSize {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		page, pageErr := service.app.FindRecordsByFilter(
			collection, filter, "+seq, +id", listPageSize, offset, params,
		)
		if pageErr != nil {
			return nil, storageError()
		}
		for _, stored := range page {
			row, decodeErr := recordFromStored(stored)
			if decodeErr != nil {
				return nil, decodeErr
			}
			if err := service.validateLegacyRow(row); err != nil {
				return nil, storageError()
			}
			result = append(result, row)
		}
		if len(page) < listPageSize {
			return result, nil
		}
	}
}

// ---- writes ----

// SaveInstallation persists one installation snapshot with integer CAS on
// the snapshot revision. expectedRevision == nil means the installation
// must not exist yet (create), matching the previous owner's semantics.
func (service *Service) SaveInstallation(
	ctx context.Context,
	snapshot json.RawMessage,
	expectedRevision *int64,
) (json.RawMessage, error) {
	identity, err := validateSnapshot(snapshot)
	if err != nil {
		return nil, err
	}
	var saved json.RawMessage
	if err := service.ValidateProject(identity.projectKey); err != nil {
		return nil, err
	}
	err = service.transact(ctx, func(txApp core.App) error {
		current, findErr := findInstallation(txApp, identity.projectKey, identity.pluginID)
		if findErr != nil {
			return findErr
		}
		var actual *int64
		if current != nil {
			value := jsonInt(current.Payload, "revision")
			actual = &value
		}
		if !revisionMatches(actual, expectedRevision) {
			return revisionConflict(KindInstallation, deref(expectedRevision), deref(actual))
		}
		row := record{
			Kind: KindInstallation, ProjectKey: identity.projectKey,
			PluginID: identity.pluginID, ItemKey: "current",
			Payload: snapshot, Seq: 0,
		}
		if saveErr := saveRecord(txApp, row, current != nil); saveErr != nil {
			return saveErr
		}
		persisted, readErr := findInstallation(txApp, identity.projectKey, identity.pluginID)
		if readErr != nil {
			return readErr
		}
		if persisted == nil {
			return storageError()
		}
		snapshot = persisted.Payload
		event, eventErr := catalogChangedEvent(service.newID(), service.now(), snapshot)
		if eventErr != nil {
			return eventErr
		}
		if err := saveOutboxEvent(txApp, event); err != nil {
			return err
		}
		saved = snapshot
		return nil
	})
	if err != nil {
		return nil, err
	}
	return saved, nil
}

func (service *Service) DeleteInstallation(
	ctx context.Context, projectKey string, pluginID string,
	installationID string, expectedRevision int64, cleanupPrivateSettings bool,
) (bool, error) {
	if installationID == "" || expectedRevision < 1 {
		return false, requestError("plugin.request_invalid", "installation identity and revision are required", nil)
	}
	if err := service.ValidateProject(projectKey); err != nil {
		return false, err
	}
	err := service.transact(ctx, func(txApp core.App) error {
		current, err := findInstallation(txApp, projectKey, pluginID)
		if err != nil {
			return err
		}
		if current == nil || jsonText(current.Payload, "installationId") != installationID || jsonInt(current.Payload, "revision") != expectedRevision {
			return revisionConflict(KindInstallation, expectedRevision, "installation changed")
		}
		// All plugin-owned records that uninstall removes share this CAS transaction.
		// A concurrent reinstall cannot lose its private settings or package references.
		records, err := txApp.FindRecordsByFilter(recordsCollection,
			"project_key={:project} && plugin_id={:plugin}", "", 0, 0,
			dbx.Params{"project": projectKey, "plugin": pluginID})
		if err != nil {
			return storageError()
		}
		for _, stored := range records {
			kind := stored.GetString("kind")
			if kind == KindInstallation || kind == KindRevision || (cleanupPrivateSettings && kind == KindSetting) {
				if err := txApp.Delete(stored); err != nil {
					return storageError()
				}
			}
		}
		audit, err := lifecycleAudit(service.now(), current.Payload, "uninstall")
		if err != nil {
			return err
		}
		_, err = service.recordAuditTx(txApp, audit)
		return err
	})
	return err == nil, err
}

func (service *Service) SavePackageRevision(
	ctx context.Context,
	revision json.RawMessage,
) (json.RawMessage, error) {
	identity, hash, err := validateRevisionPayload(revision)
	if err != nil {
		return nil, err
	}
	if err := service.ValidateProject(identity.projectKey); err != nil {
		return nil, err
	}
	err = service.transact(ctx, func(txApp core.App) error {
		stored, findErr := findRecord(
			txApp, KindRevision, identity.projectKey,
			identity.pluginID, hash,
		)
		if findErr != nil {
			return findErr
		}
		seq := int64(0)
		if stored != nil {
			seq = int64(stored.GetInt("seq"))
		} else {
			var err error
			seq, err = nextProjectSeq(txApp, KindRevision, identity.projectKey)
			if err != nil {
				return err
			}
		}
		return saveRecord(txApp, record{
			Kind: KindRevision, ProjectKey: identity.projectKey,
			PluginID: identity.pluginID, ItemKey: hash,
			Payload: revision, Seq: seq,
		}, stored != nil)
	})
	if err != nil {
		return nil, err
	}
	return revision, nil
}

func (service *Service) DeletePackageRevision(
	ctx context.Context,
	projectKey string,
	pluginID string,
	packageHash string,
) (bool, error) {
	count, err := service.deleteWhere(ctx, KindRevision, projectKey, pluginID, packageHash)
	return count > 0, err
}

func (service *Service) DeletePackageRevisions(
	ctx context.Context,
	projectKey string,
	pluginID string,
) (int, error) {
	count, err := service.deleteWhere(ctx, KindRevision, projectKey, pluginID, "")
	return int(count), err
}

// SavePrivateSetting persists one private setting with integer CAS.
func (service *Service) SavePrivateSetting(
	ctx context.Context,
	setting json.RawMessage,
	expectedRevision *int64,
	installationID string,
	installationRevision int64,
) (json.RawMessage, error) {
	projectKey, pluginID, settingKey, err := validateSettingPayload(setting)
	if err != nil {
		return nil, err
	}
	var saved json.RawMessage
	if err := service.ValidateProject(projectKey); err != nil {
		return nil, err
	}
	err = service.transact(ctx, func(txApp core.App) error {
		installation, err := findInstallation(txApp, projectKey, pluginID)
		if err != nil {
			return err
		}
		if installationID == "" || installationRevision < 1 || installation == nil || jsonText(installation.Payload, "installationId") != installationID || jsonInt(installation.Payload, "revision") != installationRevision {
			return revisionConflict(KindInstallation, installationRevision, "installation changed")
		}
		stored, findErr := findRecord(
			txApp, KindSetting, projectKey, pluginID, settingKey,
		)
		if findErr != nil {
			return findErr
		}
		var actual *int64
		if stored != nil {
			payload, decodeErr := recordFromStored(stored)
			if decodeErr != nil {
				return decodeErr
			}
			value := jsonInt(payload.Payload, "revision")
			actual = &value
		}
		if !revisionMatches(actual, expectedRevision) {
			return revisionConflict(KindSetting, deref(expectedRevision), deref(actual))
		}
		if saveErr := saveRecord(txApp, record{
			Kind: KindSetting, ProjectKey: projectKey,
			PluginID: pluginID, ItemKey: settingKey,
			Payload: setting, Seq: 0,
		}, stored != nil); saveErr != nil {
			return saveErr
		}
		saved = setting
		return nil
	})
	if err != nil {
		return nil, err
	}
	return saved, nil
}

func (service *Service) DeletePrivateSettings(
	ctx context.Context,
	projectKey string,
	pluginID string,
) (int, error) {
	count, err := service.deleteWhere(ctx, KindSetting, projectKey, pluginID, "")
	return int(count), err
}

func (service *Service) DeletePrivateSetting(ctx context.Context, projectKey, pluginID, key string) (bool, error) {
	count, err := service.deleteWhere(ctx, KindSetting, projectKey, pluginID, key)
	return count > 0, err
}

// RecordAudit appends one audit event with a per-project monotonic
// sequence so list order matches the previous owner's insertion order.
func (service *Service) RecordAudit(
	ctx context.Context,
	event json.RawMessage,
) (json.RawMessage, error) {
	projectKey, _, _, err := validateAuditPayload(event)
	if err != nil {
		return nil, err
	}
	if err := service.ValidateProject(projectKey); err != nil {
		return nil, err
	}
	err = service.transact(ctx, func(txApp core.App) error {
		_, err := New(txApp, service.workspaceID).RecordAuditInTransaction(ctx, event)
		return err
	})
	if err != nil {
		return nil, err
	}
	return event, nil
}

// RecordAuditInTransaction appends an immutable audit inside a caller-owned
// transaction. The caller owns its single business receipt and commit notification.
func (service *Service) RecordAuditInTransaction(ctx context.Context, event json.RawMessage) (json.RawMessage, error) {
	if !service.app.IsTransactional() {
		return nil, requestError("plugin.transaction_required", "audit requires a caller-owned transaction", nil)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	projectKey, pluginID, eventID, err := validateAuditPayload(event)
	if err != nil {
		return nil, err
	}
	if err := service.ValidateProject(projectKey); err != nil {
		return nil, err
	}
	stored, err := findRecord(service.app, KindAudit, projectKey, pluginID, eventID)
	if err != nil {
		return nil, err
	}
	if stored != nil {
		// Audit events are immutable; duplicate event ids never rewrite history.
		return event, nil
	}
	return service.recordAuditTx(service.app, event)
}

// SetEnabled applies the Go-owned enable/disable transition: it validates
// blocking reasons, bumps the installation revision with CAS, records the
// lifecycle audit event and emits the durable plugin catalog change in one
// transaction. It is the sole authority for this public mutation.
func (service *Service) SetEnabled(
	ctx context.Context,
	projectKey string,
	pluginID string,
	enabled bool,
) (json.RawMessage, error) {
	return service.setEnabled(ctx, projectKey, pluginID, enabled, "", 0)
}

func (service *Service) SetEnabledForInstallation(ctx context.Context, projectKey, pluginID string, enabled bool, installationID string, expectedRevision int64) (json.RawMessage, error) {
	if installationID == "" || expectedRevision < 1 {
		return nil, invalidPayload()
	}
	return service.setEnabled(ctx, projectKey, pluginID, enabled, installationID, expectedRevision)
}

func (service *Service) setEnabled(ctx context.Context, projectKey, pluginID string, enabled bool, installationID string, expectedRevision int64) (json.RawMessage, error) {
	if projectKey == "" || pluginID == "" {
		return nil, requestError("plugin.request_invalid", "project and plugin identity is required", nil)
	}
	var result json.RawMessage
	if err := service.ValidateProject(projectKey); err != nil {
		return nil, err
	}
	err := service.transact(ctx, func(txApp core.App) error {
		current, findErr := findInstallation(txApp, projectKey, pluginID)
		if findErr != nil {
			return findErr
		}
		if current == nil {
			return notFound()
		}
		if installationID != "" && (jsonText(current.Payload, "installationId") != installationID || jsonInt(current.Payload, "revision") != expectedRevision) {
			return revisionConflict(KindInstallation, expectedRevision, "installation changed")
		}
		blocking := effectiveBlockingReasons(current.Payload)
		if enabled && len(blocking) > 0 {
			return &Error{
				Code:    "plugin_blocked",
				Message: "plugin has blocking reasons",
				Details: map[string]any{"blockingReasons": blocking},
			}
		}
		revision := jsonInt(current.Payload, "revision")
		disabledReason := any("disabled_by_user")
		if enabled {
			disabledReason = nil
		}
		updated, updateErr := updateSnapshot(
			current.Payload,
			map[string]any{
				"status":         map[bool]string{true: "enabled", false: "disabled"}[enabled],
				"disabledReason": disabledReason,
				"revision":       revision + 1,
			},
		)
		if updateErr != nil {
			return updateErr
		}
		if saveErr := saveRecord(txApp, record{
			Kind: KindInstallation, ProjectKey: projectKey,
			PluginID: pluginID, ItemKey: "current",
			Payload: updated, Seq: 0,
		}, true); saveErr != nil {
			return saveErr
		}
		persisted, readErr := findInstallation(txApp, projectKey, pluginID)
		if readErr != nil {
			return readErr
		}
		if persisted == nil {
			return storageError()
		}
		updated = persisted.Payload
		audit, auditErr := lifecycleAudit(
			service.now(), updated,
			map[bool]string{true: "enable", false: "disable"}[enabled],
		)
		if auditErr != nil {
			return auditErr
		}
		if _, recordErr := service.recordAuditTx(txApp, audit); recordErr != nil {
			return recordErr
		}
		event, eventErr := catalogChangedEvent(service.newID(), service.now(), updated)
		if eventErr != nil {
			return eventErr
		}
		if err := saveOutboxEvent(txApp, event); err != nil {
			return err
		}
		result = updated
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (service *Service) recordAuditTx(
	txApp core.App,
	event json.RawMessage,
) (json.RawMessage, error) {
	projectKey, pluginID, eventID, err := validateAuditPayload(event)
	if err != nil {
		return nil, err
	}
	seq, err := nextProjectSeq(txApp, KindAudit, projectKey)
	if err != nil {
		return nil, err
	}
	if err := saveRecord(txApp, record{
		Kind: KindAudit, ProjectKey: projectKey,
		PluginID: pluginID, ItemKey: eventID,
		Payload: event, Seq: seq,
	}, false); err != nil {
		return nil, err
	}
	return event, nil
}

func (service *Service) deleteWhere(
	ctx context.Context,
	kind string,
	projectKey string,
	pluginID string,
	itemKey string,
) (int64, error) {
	if projectKey == "" || pluginID == "" {
		return 0, requestError("plugin.request_invalid", "project and plugin identity is required", nil)
	}
	var removed int64
	if err := service.ValidateProject(projectKey); err != nil {
		return 0, err
	}
	err := service.transact(ctx, func(txApp core.App) error {
		filter := "kind={:kind} && project_key={:project} && plugin_id={:plugin}"
		params := dbx.Params{"kind": kind, "project": projectKey, "plugin": pluginID}
		if itemKey != "" {
			filter += " && item_key={:item}"
			params["item"] = itemKey
		}
		records, err := txApp.FindRecordsByFilter(
			recordsCollection, filter, "", 0, 0, params,
		)
		if err != nil {
			return storageError()
		}
		for _, stored := range records {
			if err := txApp.Delete(stored); err != nil {
				return storageError()
			}
			removed++
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return removed, nil
}

// ---- legacy import ----

// ImportLegacySQLite imports the four record kinds from a legacy Python
// plugins.db file. The source is opened read-only and never written; the
// import and the durable completion marker commit in one transaction. The
// marker is anchored to the stable workspace UUID plus the fixed legacy
// schema version, so a completed import can never be re-run against the
// same workspace (relocation keeps identity; the file path is not
// identity), and any target conflict without a marker fails closed without
// touching the source file.
func (service *Service) ImportLegacySQLite(
	ctx context.Context,
	sourcePath string,
) (ImportResult, error) {
	if sourcePath == "" {
		return ImportResult{}, requestError("plugin.request_invalid", "source path is required", nil)
	}
	if service.workspaceID == "" {
		return ImportResult{}, storageError()
	}
	markerKey := service.ImportMarkerKey()
	marker, err := service.findMarker(markerKey)
	if err != nil {
		return ImportResult{}, err
	}
	if marker != nil {
		return ImportResult{
			Status:      ImportStatusAlreadyComplete,
			RecordCount: marker.RecordCount,
		}, nil
	}
	var rows []record
	var readErr error
	if _, statErr := os.Stat(sourcePath); statErr == nil {
		rows, readErr = readLegacyPluginRecords(ctx, sourcePath)
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return ImportResult{}, legacySourceInvalid(statErr)
	}
	// A new workspace has no old store. Persist the same completion marker
	// so a copied legacy file can never later override the Go catalog.
	if readErr != nil {
		return ImportResult{}, readErr
	}
	for index := range rows {
		if validateErr := service.validateLegacyRow(rows[index]); validateErr != nil {
			return ImportResult{}, validateErr
		}
	}
	var imported int64
	err = service.transact(ctx, func(txApp core.App) error {
		// Recheck under the writer transaction; an earlier importer may have
		// committed while the read-only source was being decoded.
		txService := *service
		txService.app = txApp
		if existing, err := txService.findMarker(markerKey); err != nil {
			return err
		} else if existing != nil {
			imported = existing.RecordCount
			return writecoordinator.ReplayedBusinessWrite(ctx, "plugin.import", markerKey)
		}
		count, err := txApp.CountRecords(recordsCollection)
		if err != nil {
			return storageError()
		}
		if count != 0 {
			return requestError("plugin.import_conflict", "plugin target is populated without an import completion marker", nil)
		}
		for _, row := range rows {
			stored, findErr := findRecord(txApp, row.Kind, row.ProjectKey, row.PluginID, row.ItemKey)
			if findErr != nil {
				return findErr
			}
			if stored != nil {
				return &Error{
					Code: "plugin.import_conflict",
					Message: fmt.Sprintf(
						"target already holds %s record %s/%s/%s without a completed import marker",
						row.Kind, row.ProjectKey, row.PluginID, row.ItemKey,
					),
					Details: map[string]any{
						"kind": row.Kind, "projectKey": row.ProjectKey,
						"pluginId": row.PluginID, "itemKey": row.ItemKey,
					},
				}
			}
			if row.Kind == KindAudit || row.Kind == KindRevision {
				seq, seqErr := nextProjectSeq(txApp, row.Kind, row.ProjectKey)
				if seqErr != nil {
					return seqErr
				}
				row.Seq = seq
			}
			if saveErr := saveRecord(txApp, row, false); saveErr != nil {
				return saveErr
			}
			imported++
		}
		collection, findErr := txApp.FindCollectionByNameOrId(markersCollection)
		if findErr != nil {
			return storageError()
		}
		marker := core.NewRecord(collection)
		marker.Set("source_key", markerKey)
		marker.Set("source_path", sourcePath)
		marker.Set("record_count", imported)
		marker.Set("completed_at", service.now())
		if err := txApp.Save(marker); err != nil {
			return storageError()
		}
		return nil
	})
	if err != nil {
		return ImportResult{}, err
	}
	return ImportResult{Status: ImportStatusImported, RecordCount: imported}, nil
}

// validateLegacyRow proves a legacy row belongs to this workspace and that
// its column identity matches the payload's own embedded identity. Column
// values alone never authorize an import.
func (service *Service) validateLegacyRow(row record) error {
	projectKey := service.ProjectKey()
	if row.ProjectKey != projectKey {
		return requestError(
			"plugin.import_source_invalid",
			"legacy record does not belong to this workspace",
			map[string]any{"kind": row.Kind, "projectKey": row.ProjectKey},
		)
	}
	switch row.Kind {
	case KindInstallation:
		identity, err := validateSnapshot(row.Payload)
		if err != nil {
			return err
		}
		if identity.projectKey != row.ProjectKey || identity.pluginID != row.PluginID ||
			row.ItemKey != "current" {
			return rowIdentityInvalid(row)
		}
	case KindRevision:
		identity, itemKey, err := validateRevisionPayload(row.Payload)
		if err != nil {
			return err
		}
		if identity.projectKey != row.ProjectKey || identity.pluginID != row.PluginID ||
			itemKey != row.ItemKey {
			return rowIdentityInvalid(row)
		}
	case KindSetting:
		projectKey, pluginID, settingKey, err := validateSettingPayload(row.Payload)
		if err != nil {
			return err
		}
		if projectKey != row.ProjectKey || pluginID != row.PluginID ||
			settingKey != row.ItemKey {
			return rowIdentityInvalid(row)
		}
	case KindAudit:
		projectKey, pluginID, eventID, err := validateAuditPayload(row.Payload)
		if err != nil {
			return err
		}
		if projectKey != row.ProjectKey || pluginID != row.PluginID ||
			eventID != row.ItemKey {
			return rowIdentityInvalid(row)
		}
	default:
		return rowIdentityInvalid(row)
	}
	return nil
}

func rowIdentityInvalid(row record) *Error {
	return requestError(
		"plugin.import_source_invalid",
		"legacy record identity does not match its payload",
		map[string]any{
			"kind": row.Kind, "projectKey": row.ProjectKey,
			"pluginId": row.PluginID, "itemKey": row.ItemKey,
		},
	)
}

func (service *Service) findMarker(sourceKey string) (*ImportMarker, error) {
	stored, err := service.app.FindFirstRecordByFilter(
		markersCollection, "source_key={:key}", dbx.Params{"key": sourceKey},
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, storageError()
	}
	return &ImportMarker{
		SourceKey:   stored.GetString("source_key"),
		RecordCount: int64(stored.GetInt("record_count")),
	}, nil
}

type ImportMarker struct {
	SourceKey   string
	RecordCount int64
}

func (service *Service) LegacyImportComplete() (bool, error) {
	marker, err := service.findMarker(service.ImportMarkerKey())
	return marker != nil, err
}

const (
	ImportStatusImported        = "imported"
	ImportStatusAlreadyComplete = "already_complete"
)

type ImportResult struct {
	Status      string `json:"status"`
	RecordCount int64  `json:"recordCount"`
}

// ---- storage helpers ----

// Only audit summaries use this seam: HTML-escaping the stored JSON before
// projection can expand valid details beyond the legacy read limit.
func recordFromStoredRaw(stored *core.Record) (record, error) {
	column, _ := stored.GetRaw("payload_json").(pbtypes.JSONRaw)
	payload := json.RawMessage(column)
	if len(payload) == 0 || !json.Valid(payload) || len(payload) > maxPayloadBytes {
		return record{}, storageError()
	}
	return record{
		Kind:       stored.GetString("kind"),
		ProjectKey: stored.GetString("project_key"),
		PluginID:   stored.GetString("plugin_id"),
		ItemKey:    stored.GetString("item_key"),
		Payload:    payload,
		Seq:        int64(stored.GetInt("seq")),
	}, nil
}

func recordFromStored(stored *core.Record) (record, error) {
	raw, err := json.Marshal(stored.GetRaw("payload_json"))
	if err != nil {
		return record{}, storageError()
	}
	if !json.Valid(raw) || len(raw) > maxPayloadBytes {
		return record{}, storageError()
	}
	if stored.GetString("kind") == KindInstallation {
		raw, err = updateSnapshot(raw, map[string]any{"installationId": stored.Id})
		if err != nil {
			return record{}, err
		}
	}
	return record{
		Kind:       stored.GetString("kind"),
		ProjectKey: stored.GetString("project_key"),
		PluginID:   stored.GetString("plugin_id"),
		ItemKey:    stored.GetString("item_key"),
		Payload:    raw,
		Seq:        int64(stored.GetInt("seq")),
	}, nil
}

func findRecord(
	app core.App,
	kind string,
	projectKey string,
	pluginID string,
	itemKey string,
) (*core.Record, error) {
	stored, err := app.FindFirstRecordByFilter(
		recordsCollection,
		"kind={:kind} && project_key={:project} && plugin_id={:plugin} && item_key={:item}",
		dbx.Params{
			"kind": kind, "project": projectKey,
			"plugin": pluginID, "item": itemKey,
		},
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, storageError()
	}
	return stored, nil
}

func findInstallation(
	app core.App,
	projectKey string,
	pluginID string,
) (*record, error) {
	stored, err := findRecord(app, KindInstallation, projectKey, pluginID, "current")
	if err != nil || stored == nil {
		return nil, err
	}
	decoded, decodeErr := recordFromStored(stored)
	if decodeErr != nil {
		return nil, decodeErr
	}
	return &decoded, nil
}

func saveRecord(app core.App, row record, exists bool) error {
	collection, err := app.FindCollectionByNameOrId(recordsCollection)
	if err != nil {
		return storageError()
	}
	var stored *core.Record
	if exists {
		found, findErr := findRecord(app, row.Kind, row.ProjectKey, row.PluginID, row.ItemKey)
		if findErr != nil {
			return findErr
		}
		if found == nil {
			return storageError()
		}
		stored = found
	} else {
		stored = core.NewRecord(collection)
	}
	stored.Set("kind", row.Kind)
	stored.Set("project_key", row.ProjectKey)
	stored.Set("plugin_id", row.PluginID)
	stored.Set("item_key", row.ItemKey)
	if row.Kind == KindInstallation {
		payload, err := decodePayload(row.Payload)
		if err != nil {
			return err
		}
		// The caller can echo an identity, but only PocketBase owns it.
		if claimed := textValue(payload["installationId"]); claimed != "" && (!exists || claimed != stored.Id) {
			return invalidPayload()
		}
		delete(payload, "installationId")
		row.Payload, err = json.Marshal(payload)
		if err != nil {
			return storageError()
		}
	}
	stored.Set("payload_json", pbtypes.JSONRaw(row.Payload))
	stored.Set("seq", row.Seq)
	if err := app.Save(stored); err != nil {
		return storageError()
	}
	return nil
}

func nextProjectSeq(
	app core.App,
	kind string,
	projectKey string,
) (int64, error) {
	var current int64
	err := app.ConcurrentDB().NewQuery(
		"SELECT COALESCE(MAX(seq), 0) FROM " + recordsCollection +
			" WHERE kind={:kind} AND project_key={:project}",
	).Bind(dbx.Params{"kind": kind, "project": projectKey}).Row(&current)
	if err != nil || current < 0 {
		return 0, storageError()
	}
	return current + 1, nil
}

func saveOutboxEvent(
	app core.App,
	event CatalogChangedEvent,
) error {
	collection, err := app.FindCollectionByNameOrId("vibetable_outbox")
	if err != nil {
		return storageError()
	}
	raw, err := json.Marshal(event)
	if err != nil {
		return storageError()
	}
	stored := core.NewRecord(collection)
	stored.Set("event_id", event.EventID)
	stored.Set("topic", event.Topic)
	stored.Set("payload_json", pbtypes.JSONRaw(raw))
	stored.Set("status", "pending")
	stored.Set("attempts", 0)
	if err := app.Save(stored); err != nil {
		return storageError()
	}
	return nil
}

func catalogChangedEvent(
	eventID string,
	occurredAt time.Time,
	snapshot json.RawMessage,
) (CatalogChangedEvent, error) {
	revision := jsonInt(snapshot, "revision")
	pluginID := snapshotID(snapshot)
	// Shared absolute paths describe another machine after replication. They
	// never cross SSE and never authorize resource access on this machine.
	projected, err := updateSnapshot(snapshot, map[string]any{"sourceLocation": "host-managed", "developmentSourceLocation": nil})
	if err != nil {
		return CatalogChangedEvent{}, err
	}
	return CatalogChangedEvent{
		ContractVersion: mutationpkg.ContractVersion,
		Topic:           "plugin.catalog.changed",
		EventID:         eventID,
		OccurredAt:      occurredAt.Format(time.RFC3339),
		Contract:        "vibetable.plugin-event.v1", EventType: "plugin.catalog.changed",
		ProjectKey: jsonText(snapshot, "projectKey"), EntityID: pluginID,
		Revision: revision, Snapshot: projected,
	}, nil
}

type CatalogChangedEvent struct {
	ContractVersion string          `json:"contractVersion"`
	Topic           string          `json:"topic"`
	EventID         string          `json:"eventId"`
	OccurredAt      string          `json:"occurredAt"`
	Contract        string          `json:"contract"`
	EventType       string          `json:"eventType"`
	ProjectKey      string          `json:"projectKey"`
	EntityID        string          `json:"entityId"`
	Revision        int64           `json:"revision"`
	Snapshot        json.RawMessage `json:"snapshot"`
}

// ---- payload helpers ----

type payloadIdentity struct {
	projectKey string
	pluginID   string
}

func decodePayload(raw json.RawMessage) (map[string]any, error) {
	if len(raw) == 0 || len(raw) > maxPayloadBytes || !json.Valid(raw) {
		return nil, requestError("plugin.request_invalid", "payload must be one JSON object", nil)
	}
	decoder := json.NewDecoder(strings.NewReader(string(raw)))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return nil, requestError("plugin.request_invalid", "payload must be one JSON object", nil)
	}
	var trailing any
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		return nil, requestError("plugin.request_invalid", "payload must be one JSON object", nil)
	}
	object, ok := value.(map[string]any)
	if !ok {
		return nil, requestError("plugin.request_invalid", "payload must be one JSON object", nil)
	}
	return object, nil
}

func validateSnapshot(raw json.RawMessage) (payloadIdentity, error) {
	object, err := decodePayload(raw)
	if err != nil {
		return payloadIdentity{}, err
	}
	if err := validateSnapshotFields(object); err != nil {
		return payloadIdentity{}, err
	}
	projectKey := textValue(object["projectKey"])
	pluginID := textValue(object["pluginId"])
	if projectKey == "" || pluginID == "" {
		return payloadIdentity{}, requestError(
			"plugin.request_invalid", "projectKey and pluginId are required", nil,
		)
	}
	if !hasInt(object, "revision") {
		return payloadIdentity{}, requestError(
			"plugin.request_invalid", "snapshot revision is required", nil,
		)
	}
	return payloadIdentity{projectKey: projectKey, pluginID: pluginID}, nil
}

func validateRevisionPayload(raw json.RawMessage) (payloadIdentity, string, error) {
	object, err := decodePayload(raw)
	if err != nil {
		return payloadIdentity{}, "", err
	}
	if err := validateObject(object, "projectKey pluginId version packageHash localPath manifest state", "projectKey pluginId version packageHash localPath state"); err != nil {
		return payloadIdentity{}, "", err
	}
	if state := object["state"]; state != "current" && state != "rollback" && state != "retired" {
		return payloadIdentity{}, "", invalidPayload()
	}
	if err := validateManifest(object["manifest"], textValue(object["pluginId"]), textValue(object["version"])); err != nil {
		return payloadIdentity{}, "", err
	}
	projectKey := textValue(object["projectKey"])
	pluginID := textValue(object["pluginId"])
	packageHash := textValue(object["packageHash"])
	localPath := textValue(object["localPath"])
	if projectKey == "" || pluginID == "" || packageHash == "" || localPath == "" {
		return payloadIdentity{}, "", requestError(
			"plugin.request_invalid",
			"projectKey, pluginId, packageHash and localPath are required", nil,
		)
	}
	return payloadIdentity{projectKey, pluginID}, packageHash, nil
}

func validateSettingPayload(raw json.RawMessage) (string, string, string, error) {
	object, err := decodePayload(raw)
	if err != nil {
		return "", "", "", err
	}
	if err := validateObject(object, "projectKey pluginId settingKey value revision", "projectKey pluginId settingKey"); err != nil {
		return "", "", "", err
	}
	if _, ok := object["value"]; !ok {
		return "", "", "", invalidPayload()
	}
	projectKey := textValue(object["projectKey"])
	pluginID := textValue(object["pluginId"])
	settingKey := textValue(object["settingKey"])
	if projectKey == "" || pluginID == "" || settingKey == "" {
		return "", "", "", requestError(
			"plugin.request_invalid",
			"projectKey, pluginId and settingKey are required", nil,
		)
	}
	if !hasInt(object, "revision") {
		return "", "", "", requestError(
			"plugin.request_invalid", "setting revision is required", nil,
		)
	}
	return projectKey, pluginID, settingKey, nil
}

func validateAuditPayload(raw json.RawMessage) (string, string, string, error) {
	object, err := decodePayload(raw)
	if err != nil {
		return "", "", "", err
	}
	if err := validateObject(object, "eventId projectKey pluginId pluginVersion packageHash eventType outcome actionId runId actor risk targetCollection targetCount startedAt finishedAt durationMs errorCode details", "eventId projectKey pluginId pluginVersion packageHash eventType outcome actor startedAt"); err != nil {
		return "", "", "", err
	}
	if _, err := time.Parse(time.RFC3339, textValue(object["startedAt"])); err != nil {
		return "", "", "", invalidPayload()
	}
	if _, ok := object["details"].(map[string]any); !ok {
		return "", "", "", invalidPayload()
	}
	projectKey := textValue(object["projectKey"])
	pluginID := textValue(object["pluginId"])
	eventID := textValue(object["eventId"])
	eventType := textValue(object["eventType"])
	if projectKey == "" || pluginID == "" || eventID == "" || eventType == "" {
		return "", "", "", requestError(
			"plugin.request_invalid",
			"projectKey, pluginId, eventId and eventType are required", nil,
		)
	}
	return projectKey, pluginID, eventID, nil
}

func lifecycleAudit(
	occurredAt time.Time,
	snapshot json.RawMessage,
	eventType string,
) (json.RawMessage, error) {
	object, err := decodePayload(snapshot)
	if err != nil {
		return nil, err
	}
	timestamp := occurredAt.Truncate(time.Second).Format("2006-01-02T15:04:05Z07:00")
	// Field set and order follow the previous owner's serialized
	// PluginAuditEvent (camelCase aliases, explicit nulls, default actor).
	event := map[string]any{
		"eventId":          "audit-" + security.RandomString(16),
		"projectKey":       textValue(object["projectKey"]),
		"pluginId":         textValue(object["pluginId"]),
		"pluginVersion":    textValue(object["version"]),
		"packageHash":      textValue(object["packageHash"]),
		"eventType":        eventType,
		"outcome":          "succeeded",
		"actionId":         nil,
		"runId":            nil,
		"actor":            "local-user",
		"risk":             nil,
		"targetCollection": nil,
		"targetCount":      nil,
		"startedAt":        timestamp,
		"finishedAt":       timestamp,
		"durationMs":       0,
		"errorCode":        nil,
		"details":          map[string]any{},
	}
	return json.Marshal(event)
}

func updateSnapshot(
	raw json.RawMessage,
	changes map[string]any,
) (json.RawMessage, error) {
	object, err := decodePayload(raw)
	if err != nil {
		return nil, err
	}
	for key, value := range changes {
		if value == nil {
			object[key] = nil
			continue
		}
		object[key] = value
	}
	return json.Marshal(object)
}

func clearKey(raw json.RawMessage, key string) json.RawMessage {
	object, err := decodePayload(raw)
	if err != nil {
		return raw
	}
	if _, exists := object[key]; exists {
		object[key] = nil
		updated, marshalErr := json.Marshal(object)
		if marshalErr != nil {
			return raw
		}
		return updated
	}
	return raw
}

func jsonInt(raw json.RawMessage, key string) int64 {
	object, err := decodePayload(raw)
	if err != nil {
		return 0
	}
	number, ok := object[key].(json.Number)
	if !ok {
		return 0
	}
	value, err := number.Int64()
	if err != nil {
		return 0
	}
	return value
}

func hasInt(object map[string]any, key string) bool {
	number, ok := object[key].(json.Number)
	if !ok {
		return false
	}
	value, err := number.Int64()
	return err == nil && value > 0
}

func jsonText(raw json.RawMessage, key string) string {
	object, err := decodePayload(raw)
	if err != nil {
		return ""
	}
	return textValue(object[key])
}

func jsonStrings(raw json.RawMessage, key string) []string {
	object, err := decodePayload(raw)
	if err != nil {
		return nil
	}
	rawList, ok := object[key].([]any)
	if !ok {
		return nil
	}
	result := make([]string, 0, len(rawList))
	for _, item := range rawList {
		if value := textValue(item); value != "" {
			result = append(result, value)
		}
	}
	return result
}

func snapshotID(raw json.RawMessage) string {
	return jsonText(raw, "pluginId")
}

func textValue(value any) string {
	text, ok := value.(string)
	if !ok {
		return ""
	}
	return text
}

func revisionMatches(actual *int64, expected *int64) bool {
	if actual == nil || expected == nil {
		return actual == nil && expected == nil
	}
	return *actual == *expected
}

func deref(value *int64) any {
	if value == nil {
		return nil
	}
	return *value
}
