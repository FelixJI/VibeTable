package workspacev2

import (
	"context"
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"errors"
	"os"

	"github.com/google/uuid"
	contractsv2 "github.com/vibetable/vibetable/sidecar/internal/contracts/v2"
	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/metadata"
	"github.com/vibetable/vibetable/sidecar/internal/protocolv2"
	"github.com/vibetable/vibetable/sidecar/internal/query"
	"github.com/vibetable/vibetable/sidecar/internal/queryschema"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

func (runtime *Runtime) registerFileHistoryHandlers() {
	runtime.dispatcher.Register("fileHistory.pathChanges", protocolv2.WorkspaceScope, runtime.queryPathChanges)
	runtime.dispatcher.Register("fileHistory.folders", protocolv2.WorkspaceScope, runtime.listFileFolders)
	runtime.dispatcher.Register("fileHistory.previewFolders", protocolv2.WorkspaceScope, runtime.previewFolders)
	runtime.dispatcher.Register("fileHistory.createFolders", protocolv2.WorkspaceScope, runtime.createFolders)
	runtime.dispatcher.Register("fileHistory.previewMoves", protocolv2.WorkspaceScope, runtime.previewMoves)
	runtime.dispatcher.Register("fileHistory.organize", protocolv2.WorkspaceScope, runtime.organizeFiles)
	runtime.dispatcher.Register("fileHistory.rename", protocolv2.WorkspaceScope, runtime.renameFile)
	runtime.dispatcher.Register(
		"fileHistory.import",
		protocolv2.WorkspaceScope,
		runtime.importFileDocument,
	)
	runtime.dispatcher.Register(
		"fileHistory.queryDocuments",
		protocolv2.WorkspaceScope,
		runtime.queryFileDocuments,
	)
	runtime.dispatcher.Register(
		"fileHistory.queryRecordDocuments",
		protocolv2.WorkspaceScope,
		runtime.queryRecordDocuments,
	)
	runtime.dispatcher.Register("fileHistory.queryUnlinkedRecords", protocolv2.WorkspaceScope, runtime.queryUnlinkedRecords)
	runtime.dispatcher.Register("fileHistory.queryRecordPins", protocolv2.WorkspaceScope, runtime.queryRecordPins)
	runtime.dispatcher.Register("fileHistory.readRecordSelectionVersion", protocolv2.WorkspaceScope, runtime.readRecordSelectionVersion)
	runtime.dispatcher.Register(
		"fileHistory.listPendingChanges",
		protocolv2.WorkspaceScope,
		runtime.listPendingFileChanges,
	)
	runtime.dispatcher.Register(
		"fileHistory.applyPendingChange",
		protocolv2.WorkspaceScope,
		runtime.applyPendingFileChange,
	)
	runtime.dispatcher.Register(
		"fileHistory.relink",
		protocolv2.WorkspaceScope,
		runtime.relinkFileDocument,
	)
	runtime.dispatcher.Register(
		"fileHistory.unlink",
		protocolv2.WorkspaceScope,
		runtime.unlinkFileDocument,
	)
	runtime.dispatcher.Register(
		"fileHistory.restore",
		protocolv2.WorkspaceScope,
		runtime.restoreFileRevision,
	)
	runtime.dispatcher.Register(
		"fileHistory.upgrade",
		protocolv2.WorkspaceScope,
		runtime.upgradeFileRevision,
	)
	runtime.dispatcher.Register(
		"fileHistory.activateLeaf",
		protocolv2.WorkspaceScope,
		runtime.activateFileLeaf,
	)
	runtime.dispatcher.Register(
		"fileHistory.materializeDiffPair",
		protocolv2.WorkspaceScope,
		runtime.materializeDiffPair,
	)
	runtime.dispatcher.Register(
		"fileHistory.assertEffectiveRevision",
		protocolv2.WorkspaceScope,
		runtime.assertEffectiveRevision,
	)
}

func (runtime *Runtime) listPendingFileChanges(
	ctx context.Context,
	_ json.RawMessage,
	paramsRaw json.RawMessage,
) (any, error) {
	if _, err := decodeStrict[struct{}](paramsRaw); err != nil {
		return nil, errors.New("file_history.request_invalid")
	}
	changes, err := runtime.state.listPendingFileChanges(ctx)
	if err != nil {
		return nil, err
	}
	return map[string]any{"changes": changes}, nil
}

type applyPendingFileChangeParams struct {
	ChangeID                  string  `json:"changeId"`
	Action                    string  `json:"action"`
	DocumentID                *string `json:"documentId"`
	ExpectedEffectiveRevision *string `json:"expectedEffectiveRevisionId"`
}

func (runtime *Runtime) applyPendingFileChange(
	ctx context.Context,
	_ json.RawMessage,
	paramsRaw json.RawMessage,
) (any, error) {
	params, err := decodeStrict[applyPendingFileChangeParams](paramsRaw)
	if err != nil || !validUUID(params.ChangeID) {
		return nil, errors.New("file_history.request_invalid")
	}
	pending, err := runtime.state.pendingFileChange(
		ctx,
		params.ChangeID,
	)
	if err != nil {
		return nil, err
	}
	if params.Action == "dismiss" {
		if params.DocumentID != nil ||
			params.ExpectedEffectiveRevision != nil {
			return nil, errors.New("file_history.request_invalid")
		}
		result := map[string]any{
			"changeId": params.ChangeID,
			"state":    "dismissed",
			"document": nil,
		}
		var deleteErr error
		if operation, dispatched := protocolv2.OperationFromContext(ctx); dispatched {
			receipt, receiptErr :=
				protocolv2.BuildContextOperationReceipt(ctx, result)
			if receiptErr != nil {
				return nil, receiptErr
			}
			deleteErr =
				runtime.state.deletePendingFileChangeWithOperationReceipt(
					ctx,
					params.ChangeID,
					operation.Session,
					receipt,
				)
		} else {
			deleteErr = deletePendingChange(ctx, runtime.state.db, params.ChangeID)
		}
		if deleteErr != nil {
			return nil, deleteErr
		}
		return result, nil
	}
	var source *filehistory.Document
	switch params.Action {
	case "new":
		if pending.Missing || params.DocumentID != nil || params.ExpectedEffectiveRevision != nil {
			return nil, errors.New("file_history.request_invalid")
		}
	case "move", "copy", "delete":
		if pending.Missing != (params.Action == "delete") ||
			params.DocumentID == nil || params.ExpectedEffectiveRevision == nil ||
			!validUUID(*params.DocumentID) || !validUUID(*params.ExpectedEffectiveRevision) ||
			!containsString(pending.CandidateDocumentIDs, *params.DocumentID) {
			return nil, errors.New("file_history.request_invalid")
		}
		candidate, inspectErr := runtime.history.Inspect(*params.DocumentID)
		if inspectErr != nil || candidate.Status != filehistory.DocumentActive ||
			candidate.EffectiveRevisionID != *params.ExpectedEffectiveRevision {
			return nil, errors.Join(filehistory.ErrRevisionConflict, inspectErr)
		}
		source = &candidate
	default:
		return nil, errors.New("file_history.request_invalid")
	}

	var observation *filehistory.FileObservation
	if pending.Missing {
		if _, readErr := runtime.watcher.ReadStable(ctx, pending.RelativePath); !errors.Is(readErr, os.ErrNotExist) {
			return nil, errors.New("file_history.pending_change_stale")
		}
	} else {
		observation, err = runtime.watcher.ReadForConfirmation(ctx, pending.RelativePath, source, params.Action == "move")
		if err != nil || int64(len(observation.Content)) != pending.ObservedSize || digestBytes(observation.Content) != pending.ObservedHash {
			return nil, errors.New("file_history.pending_change_stale")
		}
		if source != nil {
			var effectiveHash string
			for _, revision := range source.Revisions {
				if revision.RevisionID == source.EffectiveRevisionID {
					effectiveHash = revision.ContentHash
					break
				}
			}
			if effectiveHash == "" || effectiveHash != pending.ObservedHash {
				return nil, errors.New("file_history.pending_change_identity_mismatch")
			}
		}
	}

	// The user chose the identity. Never run the ambiguity resolver a
	// second time, and never treat a confirmation as permission to relink.
	var documentID string
	if params.Action == "new" || params.Action == "copy" {
		documentID = uuid.NewString()
	} else {
		documentID = source.DocumentID
	}
	publication := pendingChangePublication{store: runtime.state, changeID: params.ChangeID}
	defer publication.rollback()
	mutationContext, err := publication.receiptContext(ctx, documentID)
	if err != nil {
		return nil, err
	}
	token, _ := runtime.coordinator.Current()
	var document filehistory.Document
	switch params.Action {
	case "delete":
		result, applyErr := runtime.history.ConfirmMissing(mutationContext, token, documentID, params.ExpectedEffectiveRevision, pending.RelativePath)
		document, err = result.Document, applyErr
	case "move":
		result, applyErr := runtime.history.ConfirmMove(mutationContext, token, observation)
		document, err = result.Document, applyErr
	case "new", "copy":
		comment := "Confirmed as a new external file"
		if params.Action == "copy" {
			comment = "Confirmed as an external copy"
		}
		result, applyErr := runtime.history.ConfirmFile(mutationContext, filehistory.SaveRequest{
			Token: token, DocumentID: documentID, Kind: filehistory.RevisionAutosave,
			MimeType:  filehistory.SourceMediaType(pending.RelativePath),
			CreatedBy: "pending-change:" + params.ChangeID, DeviceID: token.ClaimID, Comment: comment,
		}, observation)
		document, err = result.Document, applyErr
	}
	if err != nil {
		// Rollback can require recovery as well as report a stale read.
		// Preserve the public recovery code across the RPC boundary.
		if errors.Is(err, writecoordinator.ErrRecoveryRequired) {
			return nil, writecoordinator.ErrRecoveryRequired
		}
		if errors.Is(err, filehistory.ErrImportRecoveryRequired) {
			return nil, filehistory.ErrImportRecoveryRequired
		}
		if errors.Is(err, filehistory.ErrPathStale) || errors.Is(err, filehistory.ErrPathConflict) {
			return nil, errors.New("file_history.pending_change_stale")
		}
		return nil, err
	}
	if err := publication.commit(); err != nil {
		return nil, err
	}
	runtime.tryDrainFileHistoryAudit(context.WithoutCancel(ctx))
	projected, err := projectFileDocument(document)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"changeId": params.ChangeID,
		"state":    "applied",
		"document": projected,
	}, nil
}

func containsString(values []string, expected string) bool {
	for _, value := range values {
		if value == expected {
			return true
		}
	}
	return false
}

type relinkFileDocumentParams struct {
	DocumentID                string `json:"documentId"`
	ExpectedEffectiveRevision string `json:"expectedEffectiveRevisionId"`
	PathGrant                 string `json:"pathGrant"`
}

func (runtime *Runtime) relinkFileDocument(
	ctx context.Context,
	wireRaw json.RawMessage,
	paramsRaw json.RawMessage,
) (any, error) {
	wire, params, err := decodeFileHistoryRequest[relinkFileDocumentParams](
		wireRaw,
		paramsRaw,
	)
	if err != nil ||
		!validUUID(params.DocumentID) ||
		!validUUID(params.ExpectedEffectiveRevision) ||
		params.PathGrant == "" {
		return nil, errors.New("file_history.request_invalid")
	}
	sourcePath, err := consumePathGrant(
		ctx,
		params.PathGrant,
		"fileHistory.relink",
		wire.OperationID,
		"file-relink",
	)
	if err != nil {
		return nil, err
	}
	document, err := runtime.history.Inspect(params.DocumentID)
	if err != nil {
		return nil, err
	}
	if document.Status != filehistory.DocumentActive ||
		document.EffectiveRevisionID !=
			params.ExpectedEffectiveRevision {
		return nil, filehistory.ErrRevisionConflict
	}
	content, err := readFileBounded(sourcePath, maxSnapshotWorkingSet)
	if err != nil {
		return nil, err
	}
	// Resolve the replacement source, not the old working path.
	mimeType := filehistory.SourceMediaType(sourcePath)
	token, _ := runtime.coordinator.Current()
	mutationContext, err := fileDocumentReceiptContext(
		ctx,
		document.DocumentID,
	)
	if err != nil {
		return nil, err
	}
	result, err := runtime.history.Save(mutationContext, filehistory.SaveRequest{
		Token:                     token,
		DocumentID:                document.DocumentID,
		Path:                      document.RelativePath,
		ExpectedEffectiveRevision: &params.ExpectedEffectiveRevision,
		Kind:                      filehistory.RevisionFormal,
		Content:                   content,
		MimeType:                  mimeType,
		CreatedBy:                 "operation:" + wire.OperationID,
		DeviceID:                  token.ClaimID,
		Comment:                   "Relinked external file",
	})
	if err != nil {
		return nil, err
	}
	runtime.tryDrainFileHistoryAudit(context.WithoutCancel(ctx))
	return projectFileDocument(result.Document)
}

func (runtime *Runtime) queryPathChanges(ctx context.Context, _ json.RawMessage, paramsRaw json.RawMessage) (any, error) {
	// A missing target must not turn a document lookup into a workspace search.
	var params struct {
		DocumentID *string `json:"documentId"`
		Keyword    *string `json:"keyword"`
		Cursor     *string `json:"cursor"`
	}
	if err := jsonv2.Unmarshal(paramsRaw, &params, jsonv2.RejectUnknownMembers(true)); err != nil ||
		params.DocumentID == nil || params.Keyword == nil || params.Cursor == nil {
		return nil, filehistory.ErrDocumentQueryInvalid
	}
	return runtime.history.PathHistory(ctx, filehistory.PathHistoryRequest{
		DocumentID: *params.DocumentID, Keyword: *params.Keyword, Cursor: *params.Cursor,
	})
}

func (runtime *Runtime) queryFileDocuments(
	ctx context.Context,
	_ json.RawMessage,
	paramsRaw json.RawMessage,
) (any, error) {
	params, err := decodeStrict[filehistory.DocumentQueryRequest](paramsRaw)
	if err != nil || params.RecordScope != nil {
		return nil, filehistory.ErrDocumentQueryInvalid
	}
	return runtime.history.QueryDocumentsWithReferences(params, func() (filehistory.DocumentReferences, error) {
		linked, revision, err := metadata.ReadDocumentReferences(ctx, runtime.app)
		if err != nil {
			return filehistory.DocumentReferences{}, referenceQueryError(ctx)
		}
		return filehistory.DocumentReferences{Linked: linked, Revision: revision}, nil
	})
}

type recordDocumentScope struct {
	TableID string                    `json:"tableId"`
	Keyword *string                   `json:"keyword"`
	Filters *[]query.FilterExpression `json:"filters"`
}

func decodeRecordScope(raw json.RawMessage) (recordDocumentScope, error) {
	var scope recordDocumentScope
	// TableQuery uses json.Number. Keep the same literal for a filter value
	// (including in a list) while retaining strict v2 object decoding.
	numbers := jsonv2.UnmarshalFromFunc(func(dec *jsontext.Decoder, v *any) error {
		if dec.PeekKind() != '0' {
			return errors.ErrUnsupported
		}
		value, err := dec.ReadValue()
		if err == nil {
			*v = json.Number(value)
		}
		return err
	})
	if jsonv2.Unmarshal(raw, &scope, jsonv2.RejectUnknownMembers(true), jsonv2.WithUnmarshalers(numbers)) != nil ||
		scope.TableID == "" || scope.Keyword == nil || scope.Filters == nil {
		return recordDocumentScope{}, filehistory.ErrDocumentQueryInvalid
	}
	return scope, nil
}

func (runtime *Runtime) queryRecordDocuments(
	ctx context.Context,
	_ json.RawMessage,
	paramsRaw json.RawMessage,
) (any, error) {
	var params filehistory.DocumentQueryRequest
	if jsonv2.Unmarshal(paramsRaw, &params, jsonv2.RejectUnknownMembers(true)) != nil || params.ReferenceState != nil {
		return nil, filehistory.ErrDocumentQueryInvalid
	}
	scope, err := decodeRecordScope(params.RecordScope)
	if err != nil {
		return nil, err
	}
	return runtime.history.QueryDocumentsWithReferences(params, func() (filehistory.DocumentReferences, error) {
		source, err := queryschema.New(runtime.app.DataDir())
		if err != nil {
			return filehistory.DocumentReferences{}, referenceQueryError(ctx)
		}
		service := metadata.NewContentService(runtime.app, source, runtime.ValidateDocumentLink)
		result, err := service.ReadRecordDocuments(ctx, scope.TableID, query.TableQuery{
			Keyword: *scope.Keyword, Filters: *scope.Filters,
		})
		if err != nil {
			return filehistory.DocumentReferences{}, referenceQueryError(ctx)
		}
		return result, nil
	})
}

func (runtime *Runtime) queryUnlinkedRecords(ctx context.Context, _ json.RawMessage, raw json.RawMessage) (any, error) {
	return runtime.queryRecordWindow(ctx, raw, false)
}

func (runtime *Runtime) queryRecordPins(ctx context.Context, _ json.RawMessage, raw json.RawMessage) (any, error) {
	return runtime.queryRecordWindow(ctx, raw, true)
}

func (runtime *Runtime) queryRecordWindow(ctx context.Context, raw json.RawMessage, pins bool) (any, error) {
	var req struct {
		Scope       json.RawMessage `json:"recordScope"`
		Offset      *int            `json:"offset"`
		Limit       *int            `json:"limit"`
		LabelFields *[]string       `json:"labelFields"`
	}
	if jsonv2.Unmarshal(raw, &req, jsonv2.RejectUnknownMembers(true)) != nil || req.Offset == nil || req.Limit == nil || req.LabelFields == nil {
		return nil, filehistory.ErrDocumentQueryInvalid
	}
	scope, err := decodeRecordScope(req.Scope)
	page := metadata.RecordWindow{Offset: *req.Offset, Limit: *req.Limit, LabelFields: *req.LabelFields}
	if err != nil || !page.Valid() {
		return nil, filehistory.ErrDocumentQueryInvalid
	}
	source, err := queryschema.New(runtime.app.DataDir())
	if err != nil {
		return nil, referenceQueryError(ctx)
	}
	service := metadata.NewContentService(runtime.app, source, runtime.ValidateDocumentLink)
	input := query.TableQuery{Keyword: *scope.Keyword, Filters: *scope.Filters}
	var records any
	if pins {
		records, err = service.ReadRecordPins(ctx, scope.TableID, input, page, runtime.history)
	} else {
		records, err = service.ReadUnlinkedRecords(ctx, scope.TableID, input, page)
	}
	if err != nil {
		return nil, referenceQueryError(ctx)
	}
	return records, nil
}

func (runtime *Runtime) readRecordSelectionVersion(ctx context.Context, _ json.RawMessage, raw json.RawMessage) (any, error) {
	scope, err := decodeRecordScope(raw)
	if err != nil {
		return nil, err
	}
	source, err := queryschema.New(runtime.app.DataDir())
	if err != nil {
		return nil, referenceQueryError(ctx)
	}
	service := metadata.NewContentService(runtime.app, source, runtime.ValidateDocumentLink)
	version, err := service.ReadRecordSelectionVersion(ctx, scope.TableID, query.TableQuery{
		Keyword: *scope.Keyword, Filters: *scope.Filters,
	})
	if err != nil {
		return nil, referenceQueryError(ctx)
	}
	return map[string]string{"tableId": scope.TableID, "version": version}, nil
}

func referenceQueryError(ctx context.Context) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return filehistory.ErrDocumentReferencesUnavailable
}

type importFileDocumentParams struct {
	PathGrant    string `json:"pathGrant"`
	RelativePath string `json:"relativePath"`
	MimeType     string `json:"mimeType"`
}

func (runtime *Runtime) importFileDocument(
	ctx context.Context,
	wireRaw json.RawMessage,
	paramsRaw json.RawMessage,
) (any, error) {
	wire, params, err := decodeFileHistoryRequest[importFileDocumentParams](
		wireRaw,
		paramsRaw,
	)
	if err != nil || params.PathGrant == "" ||
		params.RelativePath == "" || params.MimeType == "" {
		return nil, errors.New("file_history.request_invalid")
	}
	sourcePath, err := consumePathGrant(
		ctx,
		params.PathGrant,
		"fileHistory.import",
		wire.OperationID,
		"file-import",
	)
	if err != nil {
		return nil, err
	}
	content, err := readFileBounded(sourcePath, maxSnapshotWorkingSet)
	if err != nil {
		return nil, err
	}
	token, _ := runtime.coordinator.Current()
	documentID := uuid.NewString()
	mutationContext, err := fileDocumentReceiptContext(ctx, documentID)
	if err != nil {
		return nil, err
	}
	result, err := runtime.history.Save(mutationContext, filehistory.SaveRequest{
		CreateOnly: true,
		Token:      token,
		DocumentID: documentID,
		Path:       params.RelativePath,
		Kind:       filehistory.RevisionFormal,
		Content:    content,
		MimeType:   params.MimeType,
		CreatedBy:  "operation:" + wire.OperationID,
		DeviceID:   token.ClaimID,
		Comment:    "Imported into workspace",
	})
	if err != nil {
		if errors.Is(err, filehistory.ErrImportRecoveryRequired) {
			return nil, filehistory.ErrImportRecoveryRequired
		}
		if errors.Is(err, filehistory.ErrPathConflict) {
			return nil, filehistory.ErrPathConflict
		}
		return nil, err
	}
	runtime.tryDrainFileHistoryAudit(context.WithoutCancel(ctx))
	return projectFileDocument(result.Document)
}

func (runtime *Runtime) listFileFolders(_ context.Context, _ json.RawMessage, paramsRaw json.RawMessage) (any, error) {
	if _, err := decodeStrict[struct{}](paramsRaw); err != nil {
		return nil, errors.New("file_history.request_invalid")
	}
	return map[string]any{"folders": runtime.history.Folders()}, nil
}

func (runtime *Runtime) previewFolders(_ context.Context, wireRaw, paramsRaw json.RawMessage) (any, error) {
	var params struct {
		Folder *string  `json:"folder"`
		Names  []string `json:"names"`
	}
	_, err := decodeStrict[contractsv2.WorkspaceWireScope](wireRaw)
	if err != nil || jsonv2.Unmarshal(paramsRaw, &params, jsonv2.RejectUnknownMembers(true)) != nil || params.Folder == nil || len(params.Names) == 0 {
		return nil, errors.New("file_history.request_invalid")
	}
	return runtime.history.PreviewFolders(*params.Folder, params.Names)
}

func (runtime *Runtime) createFolders(ctx context.Context, wireRaw, paramsRaw json.RawMessage) (any, error) {
	var params struct {
		Folder    *string  `json:"folder"`
		Names     []string `json:"names"`
		PreviewID string   `json:"previewId"`
	}
	_, err := decodeStrict[contractsv2.WorkspaceWireScope](wireRaw)
	if err != nil || jsonv2.Unmarshal(paramsRaw, &params, jsonv2.RejectUnknownMembers(true)) != nil ||
		params.Folder == nil || len(params.Names) == 0 || !validUUID(params.PreviewID) {
		return nil, errors.New("file_history.request_invalid")
	}
	return runtime.applyFileOrganization(ctx, len(params.Names), func(ctx context.Context, token writecoordinator.Token) error {
		return runtime.history.CreateFolders(ctx, token, params.PreviewID, *params.Folder, params.Names)
	})
}

// Keep overrides out of the standalone rename source. An explicit null
// or empty override is malformed, whereas omitting it keeps the basename.
func decodeMoveRequest(wireRaw, paramsRaw json.RawMessage) (string, []filehistory.MoveEntry, error) {
	var params struct {
		Folder  *string `json:"folder"`
		Entries []struct {
			filehistory.MoveEntry
			Name json.RawMessage `json:"targetName"`
		} `json:"entries"`
	}
	_, err := decodeStrict[contractsv2.WorkspaceWireScope](wireRaw)
	if err != nil || jsonv2.Unmarshal(paramsRaw, &params, jsonv2.RejectUnknownMembers(true)) != nil ||
		params.Folder == nil || params.Entries == nil {
		return "", nil, errors.New("file_history.request_invalid")
	}
	entries := make([]filehistory.MoveEntry, len(params.Entries))
	for i, entry := range params.Entries {
		entries[i] = entry.MoveEntry
		if entry.Name != nil && (jsonv2.Unmarshal(entry.Name, &entries[i].TargetName) != nil || entries[i].TargetName == "") {
			return "", nil, errors.New("file_history.request_invalid")
		}
	}
	return *params.Folder, entries, nil
}

func (runtime *Runtime) previewMoves(_ context.Context, wireRaw, paramsRaw json.RawMessage) (any, error) {
	folder, entries, err := decodeMoveRequest(wireRaw, paramsRaw)
	if err != nil {
		return nil, err
	}
	targets, err := runtime.history.PreviewMoves(folder, entries)
	if err != nil {
		return nil, err
	}
	return map[string]any{"targets": targets}, nil
}

func (runtime *Runtime) organizeFiles(ctx context.Context, wireRaw, paramsRaw json.RawMessage) (any, error) {
	folder, entries, err := decodeMoveRequest(wireRaw, paramsRaw)
	if err != nil {
		return nil, err
	}
	return runtime.applyFileOrganization(ctx, len(entries), func(ctx context.Context, token writecoordinator.Token) error {
		return runtime.history.Organize(ctx, token, folder, entries)
	})
}

func (runtime *Runtime) renameFile(ctx context.Context, wireRaw, paramsRaw json.RawMessage) (any, error) {
	type renameParams struct {
		RenameTo string                `json:"renameTo"`
		Entry    filehistory.MoveEntry `json:"entry"`
	}
	_, err := decodeStrict[contractsv2.WorkspaceWireScope](wireRaw)
	// Reject duplicate or case-folded names before they can redirect a rename.
	var params renameParams
	if err != nil || jsonv2.Unmarshal(paramsRaw, &params, jsonv2.RejectUnknownMembers(true)) != nil ||
		params.RenameTo == "" || !validUUID(params.Entry.DocumentID) ||
		!validUUID(params.Entry.ExpectedRevisionID) || params.Entry.ExpectedPath == "" {
		return nil, errors.New("file_history.request_invalid")
	}
	return runtime.applyFileOrganization(ctx, 1, func(ctx context.Context, token writecoordinator.Token) error {
		return runtime.history.RenameWorkingFile(ctx, token, params.Entry, params.RenameTo)
	})
}

func (runtime *Runtime) applyFileOrganization(
	ctx context.Context, count int, apply func(context.Context, writecoordinator.Token) error,
) (any, error) {
	result := map[string]any{"count": count}
	mutationContext, err := fileHistoryReceiptContext(ctx, func(filehistory.Publication) (any, error) { return result, nil })
	if err != nil {
		return nil, err
	}
	token, _ := runtime.coordinator.Current()
	if err := apply(mutationContext, token); err != nil {
		for _, code := range []error{filehistory.ErrMoveRecoveryRequired, filehistory.ErrExclusiveMoveUnavailable, filehistory.ErrPathStale, filehistory.ErrPathConflict} {
			if errors.Is(err, code) {
				return nil, code
			}
		}
		return nil, err
	}
	runtime.tryDrainFileHistoryAudit(context.WithoutCancel(ctx))
	return result, nil
}

type unlinkFileDocumentParams struct {
	DocumentID                string `json:"documentId"`
	ExpectedEffectiveRevision string `json:"expectedEffectiveRevisionId"`
}

func (runtime *Runtime) unlinkFileDocument(
	ctx context.Context,
	wireRaw json.RawMessage,
	paramsRaw json.RawMessage,
) (any, error) {
	_, params, err := decodeFileHistoryRequest[unlinkFileDocumentParams](
		wireRaw,
		paramsRaw,
	)
	if err != nil ||
		!validUUID(params.DocumentID) ||
		!validUUID(params.ExpectedEffectiveRevision) {
		return nil, errors.New("file_history.request_invalid")
	}
	token, _ := runtime.coordinator.Current()
	mutationContext, err := fileDocumentReceiptContext(
		ctx,
		params.DocumentID,
	)
	if err != nil {
		return nil, err
	}
	result, err := runtime.history.Delete(
		mutationContext,
		token,
		params.DocumentID,
		&params.ExpectedEffectiveRevision,
	)
	if err != nil {
		return nil, err
	}
	runtime.tryDrainFileHistoryAudit(context.WithoutCancel(ctx))
	return projectFileDocument(result.Document)
}

type restoreFileRevisionParams struct {
	DocumentID                string `json:"documentId"`
	ExpectedEffectiveRevision string `json:"expectedEffectiveRevisionId"`
	HistoricalRevisionID      string `json:"historicalRevisionId"`
}

func (runtime *Runtime) restoreFileRevision(
	ctx context.Context,
	wireRaw json.RawMessage,
	paramsRaw json.RawMessage,
) (any, error) {
	wire, params, err := decodeFileHistoryRequest[restoreFileRevisionParams](
		wireRaw,
		paramsRaw,
	)
	if err != nil ||
		!validUUID(params.DocumentID) ||
		!validUUID(params.ExpectedEffectiveRevision) ||
		!validUUID(params.HistoricalRevisionID) {
		return nil, errors.New("file_history.request_invalid")
	}
	token, _ := runtime.coordinator.Current()
	mutationContext, err := fileRevisionReceiptContext(
		ctx,
		params.DocumentID,
	)
	if err != nil {
		return nil, err
	}
	result, err := runtime.history.Restore(
		mutationContext,
		filehistory.RestoreRequest{
			Token:                     token,
			DocumentID:                params.DocumentID,
			TargetRevisionID:          params.HistoricalRevisionID,
			ExpectedEffectiveRevision: &params.ExpectedEffectiveRevision,
			CreatedBy:                 "operation:" + wire.OperationID,
			DeviceID:                  token.ClaimID,
			Comment:                   "Restored from file history",
		},
	)
	if err != nil {
		return nil, err
	}
	runtime.tryDrainFileHistoryAudit(context.WithoutCancel(ctx))
	return fileRevisionResult(result.Revision)
}

type upgradeFileRevisionParams struct {
	DocumentID string `json:"documentId"`
	RevisionID string `json:"revisionId"`
	PathGrant  string `json:"pathGrant"`
}

func (runtime *Runtime) upgradeFileRevision(
	ctx context.Context,
	wireRaw json.RawMessage,
	paramsRaw json.RawMessage,
) (any, error) {
	wire, params, err := decodeFileHistoryRequest[upgradeFileRevisionParams](
		wireRaw,
		paramsRaw,
	)
	if err != nil ||
		!validUUID(params.DocumentID) ||
		!validUUID(params.RevisionID) ||
		params.PathGrant == "" {
		return nil, errors.New("file_history.request_invalid")
	}
	sourcePath, err := consumePathGrant(
		ctx,
		params.PathGrant,
		"fileHistory.upgrade",
		wire.OperationID,
		"file-upgrade",
	)
	if err != nil {
		return nil, err
	}
	document, err := runtime.history.Inspect(params.DocumentID)
	if err != nil {
		return nil, err
	}
	var sourceRevision *filehistory.Revision
	for index := range document.Revisions {
		if document.Revisions[index].RevisionID == params.RevisionID {
			sourceRevision = &document.Revisions[index]
			break
		}
	}
	if sourceRevision == nil {
		return nil, filehistory.ErrRevisionNotFound
	}
	content, err := readFileBounded(sourcePath, maxSnapshotWorkingSet)
	if err != nil {
		return nil, err
	}
	// A replacement may have a different format. Never inherit the parent's
	// type for an unrecognized upload.
	mimeType := filehistory.SourceMediaType(sourcePath)
	token, _ := runtime.coordinator.Current()
	mutationContext, err := fileRevisionReceiptContext(
		ctx,
		document.DocumentID,
	)
	if err != nil {
		return nil, err
	}
	result, err := runtime.history.Save(mutationContext, filehistory.SaveRequest{
		Token:                     token,
		DocumentID:                document.DocumentID,
		Path:                      document.RelativePath,
		ParentRevisionID:          params.RevisionID,
		ExpectedEffectiveRevision: &document.EffectiveRevisionID,
		Kind:                      filehistory.RevisionFormal,
		Content:                   content,
		MimeType:                  mimeType,
		CreatedBy:                 "operation:" + wire.OperationID,
		DeviceID:                  token.ClaimID,
		Comment:                   "Upgraded to a formal file revision",
	})
	if err != nil {
		return nil, err
	}
	runtime.tryDrainFileHistoryAudit(context.WithoutCancel(ctx))
	return fileRevisionResult(result.Revision)
}

type activateFileLeafParams struct {
	DocumentID                string `json:"documentId"`
	ExpectedEffectiveRevision string `json:"expectedEffectiveRevisionId"`
	TargetLeafRevisionID      string `json:"targetLeafRevisionId"`
}

func (runtime *Runtime) activateFileLeaf(
	ctx context.Context,
	wireRaw json.RawMessage,
	paramsRaw json.RawMessage,
) (any, error) {
	_, params, err := decodeFileHistoryRequest[activateFileLeafParams](
		wireRaw,
		paramsRaw,
	)
	if err != nil ||
		!validUUID(params.DocumentID) ||
		!validUUID(params.ExpectedEffectiveRevision) ||
		!validUUID(params.TargetLeafRevisionID) {
		return nil, errors.New("file_history.request_invalid")
	}
	token, _ := runtime.coordinator.Current()
	mutationContext, err := fileHistoryReceiptContext(
		ctx,
		func(publication filehistory.Publication) (any, error) {
			document, err := publicationDocument(
				publication,
				params.DocumentID,
			)
			if err != nil {
				return nil, err
			}
			return map[string]any{
				"revisionId": params.TargetLeafRevisionID,
				"effective": document.EffectiveRevisionID ==
					params.TargetLeafRevisionID,
			}, nil
		},
	)
	if err != nil {
		return nil, err
	}
	result, err := runtime.history.ActivateLeaf(
		mutationContext,
		token,
		params.DocumentID,
		params.TargetLeafRevisionID,
		&params.ExpectedEffectiveRevision,
	)
	if err != nil {
		return nil, err
	}
	runtime.tryDrainFileHistoryAudit(context.WithoutCancel(ctx))
	return map[string]any{
		"revisionId": params.TargetLeafRevisionID,
		"effective": result.Document.EffectiveRevisionID ==
			params.TargetLeafRevisionID,
	}, nil
}

func decodeFileHistoryRequest[T any](
	wireRaw json.RawMessage,
	paramsRaw json.RawMessage,
) (contractsv2.WorkspaceWireScope, T, error) {
	wire, err := decodeStrict[contractsv2.WorkspaceWireScope](wireRaw)
	if err != nil {
		var zero T
		return contractsv2.WorkspaceWireScope{}, zero, err
	}
	params, err := decodeStrict[T](paramsRaw)
	return wire, params, err
}

func fileRevisionResult(revision filehistory.Revision) (map[string]any, error) {
	if revision.RevisionOrdinal == 0 {
		if revision.LocalSequence == nil ||
			*revision.LocalSequence == 0 ||
			revision.FormalVersion != nil {
			return nil, errors.New("file_history.provisional_revision_invalid")
		}
	} else if revision.FormalVersion == nil {
		return nil, errors.New("file_history.formal_revision_required")
	}
	var formalVersion any
	if revision.FormalVersion != nil {
		formalVersion = *revision.FormalVersion
	}
	var localSequence any
	if revision.LocalSequence != nil {
		localSequence = *revision.LocalSequence
	}
	return map[string]any{
		"revisionId":      revision.RevisionID,
		"revisionOrdinal": revision.RevisionOrdinal,
		"localSequence":   localSequence,
		"formalVersion":   formalVersion,
	}, nil
}

func fileHistoryReceiptContext(
	ctx context.Context,
	project func(filehistory.Publication) (any, error),
) (context.Context, error) {
	return filehistory.WithOperationReceiptBuilder(
		ctx,
		func(
			publication filehistory.Publication,
		) (protocolv2.OperationReceipt, error) {
			result, err := project(publication)
			if err != nil {
				return protocolv2.OperationReceipt{}, err
			}
			return protocolv2.BuildContextOperationReceipt(ctx, result)
		},
	)
}

func fileDocumentReceiptContext(
	ctx context.Context,
	documentID string,
) (context.Context, error) {
	return fileHistoryReceiptContext(
		ctx,
		func(publication filehistory.Publication) (any, error) {
			document, err := publicationDocument(publication, documentID)
			if err != nil {
				return nil, err
			}
			return projectFileDocument(document)
		},
	)
}

func fileRevisionReceiptContext(
	ctx context.Context,
	documentID string,
) (context.Context, error) {
	return fileHistoryReceiptContext(
		ctx,
		func(publication filehistory.Publication) (any, error) {
			document, err := publicationDocument(publication, documentID)
			if err != nil {
				return nil, err
			}
			for index := range document.Revisions {
				revision := document.Revisions[index]
				if revision.RevisionID == document.EffectiveRevisionID {
					return fileRevisionResult(revision)
				}
			}
			return nil, errors.New("filehistory.state_corrupt")
		},
	)
}

func (p *pendingChangePublication) receiptContext(
	ctx context.Context,
	documentID string,
) (context.Context, error) {
	return fileHistoryReceiptContext(
		ctx,
		func(publication filehistory.Publication) (any, error) {
			document, err := publicationDocument(publication, documentID)
			if err != nil {
				return nil, err
			}
			projected, err := projectFileDocument(document)
			if err != nil {
				return nil, err
			}
			if err := p.reserve(ctx); err != nil {
				return nil, err
			}
			return map[string]any{
				"changeId": p.changeID,
				"state":    "applied",
				"document": projected,
			}, nil
		},
	)
}

func publicationDocument(
	publication filehistory.Publication,
	documentID string,
) (filehistory.Document, error) {
	for _, document := range publication.Documents {
		if document.DocumentID == documentID {
			return document, nil
		}
	}
	return filehistory.Document{}, filehistory.ErrDocumentNotFound
}

func projectFileDocument(
	document filehistory.Document,
) (contractsv2.FileDocument, error) {
	var effective *string
	if document.EffectiveRevisionID != "" {
		value := document.EffectiveRevisionID
		effective = &value
	}
	projection := contractsv2.FileDocument{
		ContractVersion:     contractsv2.ContractVersion,
		DocumentID:          document.DocumentID,
		WorkspaceID:         document.WorkspaceID,
		RelativePath:        document.RelativePath,
		Status:              string(document.Status),
		EffectiveRevisionID: effective,
		NextRevisionOrdinal: document.NextRevisionOrdinal,
		NextFormalVersion:   document.NextFormalVersion,
	}
	return projection, projection.Validate()
}
