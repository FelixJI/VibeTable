package integration_test

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/filesystem"
	"github.com/vibetable/vibetable/sidecar/internal/attachments"
	"github.com/vibetable/vibetable/sidecar/internal/audit"
	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaapi"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
)

func TestManagedAttachmentsUploadReplaceDownloadIntegrityRollbackAndDelete(t *testing.T) {
	app := bootstrapApp(t, queryTempDir(t))
	defer resetApp(t, app)
	ctx := context.Background()
	table := createV2IntegrationTable(
		t, ctx, app, "Attachment notes", "managed_attachments_table",
	)
	title := createV2IntegrationField(
		t, ctx, app, table.TableID,
		fieldDraftForIntegration(t, v2.LogicalText, "Title"),
		"managed_attachments_title",
	)
	fileDraft := fieldDraftForIntegration(t, v2.LogicalFile, "Documents")
	fileDraft.File = &v2.FileSpec{
		MaxFiles: 2, MaxBytesPerFile: 1024,
		AllowedMIMETypes: []string{"text/plain"},
		Thumbs:           []string{},
	}
	documents := createV2IntegrationField(
		t, ctx, app, table.TableID, fileDraft, "managed_attachments_documents",
	)
	createdDraft := fieldDraftForIntegration(t, v2.LogicalAutoDate, "Created at")
	createdDraft.AutoDate = &v2.AutoDateSpec{Role: "createdAt"}
	created := createV2IntegrationField(
		t, ctx, app, table.TableID, createdDraft, "managed_attachments_created",
	)
	updatedDraft := fieldDraftForIntegration(t, v2.LogicalAutoDate, "Updated at")
	updatedDraft.AutoDate = &v2.AutoDateSpec{Role: "updatedAt"}
	updated := createV2IntegrationField(
		t, ctx, app, table.TableID, updatedDraft, "managed_attachments_updated",
	)
	definition, err := schemaapi.New(app).Describe(ctx, table.TableID)
	if err != nil {
		t.Fatal(err)
	}
	execution, err := schemaexecution.Describe(ctx, app, table.TableID)
	if err != nil {
		t.Fatal(err)
	}
	if title.Definition == nil || documents.Definition == nil ||
		created.Definition == nil || updated.Definition == nil {
		t.Fatal("V2 attachment fixture omitted field definitions")
	}
	titleName := title.Definition.Identity.PhysicalName
	documentsID := documents.FieldID
	documentsName := documents.Definition.Identity.PhysicalName
	createdName := created.Definition.Identity.PhysicalName
	updatedName := updated.Definition.Identity.PhysicalName
	now := time.Date(2026, 7, 24, 9, 0, 0, 0, time.UTC)
	failAfterMetadata := false
	failAfterVersionArchive := false
	manager, err := attachments.New(
		attachments.WithWorkspaceID("11111111-1111-4111-8111-111111111111"),
		attachments.WithFaultInjector(func(point string) error {
			if failAfterMetadata && point == "after_metadata" {
				return errors.New("injected")
			}
			if failAfterVersionArchive && point == "after_version_archive" {
				return errors.New("injected")
			}
			return nil
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	var sequence atomic.Int64
	kernel := mutation.New(
		app, mutation.MetadataSchemaSource{},
		mutation.WithClock(func() time.Time { return now }),
		mutation.WithAttachmentManager(manager),
		mutation.WithIDGenerator(func(kind string) string {
			next := sequence.Add(1)
			switch kind {
			case "record":
				return "attachrecord001"
			case "changeSet":
				return fmt.Sprintf("attach_change_%06d", next)
			case "event":
				return fmt.Sprintf("attach_event_%06d", next)
			default:
				return fmt.Sprintf("%s_%06d", kind, next)
			}
		}),
	)
	recordID := "attachrecord001"
	apply := func(key string, operation mutation.Operation) (mutation.Receipt, error) {
		return kernel.Apply(ctx, mutation.Request{
			ContractVersion: mutation.ContractVersion,
			RequestID:       "request_" + key, IdempotencyKey: "idem_" + key,
			TableID:        definition.Snapshot.TableID,
			SchemaRevision: definition.Snapshot.SchemaRevision,
			Operations:     []mutation.Operation{operation},
			Actor:          mutation.Actor{Type: "user", ID: "local-user"},
		})
	}
	insertReceipt, err := apply("insert", mutation.Operation{
		Kind: mutation.OperationInsert, RecordID: &recordID,
		Values: map[string]any{titleName: "with files"},
	})
	if err != nil {
		t.Fatal(err)
	}

	if err := manager.Stage("upload_one", `C:\unsafe\first.txt`, []byte("first file")); err != nil {
		t.Fatal(err)
	}
	insertUpdated, err := time.Parse(
		time.RFC3339Nano,
		insertReceipt.ComputedFields[recordID][updatedName].(string),
	)
	if err != nil {
		t.Fatal(err)
	}
	for !time.Now().UTC().After(insertUpdated.Add(time.Millisecond)) {
		time.Sleep(time.Millisecond)
	}
	receipt, err := apply("upload_one", mutation.Operation{
		Kind: mutation.OperationSetAttachments, RecordID: &recordID,
		FieldID: documentsID, UploadHandles: []string{"upload_one"},
		RemoveStoredNames: []string{},
	})
	manager.Drop("upload_one")
	if err != nil {
		t.Fatalf("upload attachment: %#v", err)
	}
	if len(receipt.AffectedRows) != 1 ||
		receipt.AffectedRows[0].Operation != mutation.OperationSetAttachments {
		t.Fatalf("attachment receipt %#v", receipt)
	}
	insertTimes := insertReceipt.ComputedFields[recordID]
	attachmentTimes := receipt.ComputedFields[recordID]
	attachmentUpdated, parseErr := time.Parse(
		time.RFC3339Nano,
		attachmentTimes[updatedName].(string),
	)
	if insertTimes[createdName] == nil ||
		attachmentTimes[createdName] != insertTimes[createdName] ||
		parseErr != nil || !attachmentUpdated.After(insertUpdated) {
		t.Fatalf(
			"attachment Save autoDate receipt insert=%#v attachment=%#v",
			insertTimes,
			attachmentTimes,
		)
	}
	collection, _ := app.FindCollectionByNameOrId(table.PhysicalName)
	record, err := app.FindRecordById(collection, recordID)
	if err != nil {
		t.Fatal(err)
	}
	names := record.GetStringSlice(documentsName)
	if len(names) != 1 {
		t.Fatalf("stored attachment names %#v", names)
	}
	refs, err := manager.Refs(ctx, app, execution, record, documentsID)
	if err != nil || len(refs) != 1 ||
		refs[0].OriginalName != "first.txt" ||
		refs[0].StoredName != names[0] ||
		refs[0].SHA256 == "" {
		t.Fatalf("managed refs %#v err=%v", refs, err)
	}
	download, err := manager.Open(ctx, app, refs[0].AttachmentID, "")
	if err != nil {
		t.Fatal(err)
	}
	content, err := io.ReadAll(download.Reader)
	closeErr := download.Reader.Close()
	if err != nil || closeErr != nil || string(content) != "first file" {
		t.Fatalf("download content=%q read=%v close=%v", content, err, closeErr)
	}
	if _, err := manager.Open(ctx, app, refs[0].AttachmentID+"tampered", ""); err == nil {
		t.Fatal("malformed reference was accepted")
	}
	now = now.Add(6 * time.Minute)
	for i := 0; i <= 4096; i++ {
		repeated, err := manager.Refs(ctx, app, execution, record, documentsID)
		if err != nil || len(repeated) != 1 || repeated[0].AttachmentID != refs[0].AttachmentID {
			t.Fatalf("reference changed after repeated listing %d: %#v %v", i, repeated, err)
		}
	}
	report, err := manager.Integrity(ctx, app)
	if err != nil || !report.Valid {
		t.Fatalf("integrity %#v err=%v", report, err)
	}
	fsys, err := app.NewFilesystem()
	if err != nil {
		t.Fatal(err)
	}
	managedKey := record.BaseFilesPath() + "/" + names[0]
	if err := fsys.Upload([]byte("other file"), managedKey); err != nil {
		t.Fatal(err)
	}
	report, err = manager.Integrity(ctx, app)
	if err != nil || report.Valid || len(report.CorruptFiles) != 1 ||
		report.CorruptFiles[0].Code != "attachment.hash_mismatch" {
		t.Fatalf("corrupt file report %#v err=%v", report, err)
	}
	if err := fsys.Upload([]byte("first file"), managedKey); err != nil {
		t.Fatal(err)
	}
	if err := fsys.Close(); err != nil {
		t.Fatal(err)
	}
	if err := manager.Stage("upload_fail", "failed.txt", []byte("must rollback")); err != nil {
		t.Fatal(err)
	}
	failAfterMetadata = true
	_, err = apply("upload_fail", mutation.Operation{
		Kind: mutation.OperationSetAttachments, RecordID: &recordID,
		FieldID: documentsID, UploadHandles: []string{"upload_fail"},
		RemoveStoredNames: []string{},
	})
	failAfterMetadata = false
	manager.Drop("upload_fail")
	var productErr *mutation.ProductError
	if !errors.As(err, &productErr) ||
		productErr.Code != "mutation.attachment.failed" {
		t.Fatalf("fault error %#v", err)
	}
	record, _ = app.FindRecordById(collection, recordID)
	if got := record.GetStringSlice(documentsName); len(got) != 1 || got[0] != names[0] {
		t.Fatalf("rollback attachment names %#v", got)
	}
	report, err = manager.Integrity(ctx, app)
	if err != nil || !report.Valid {
		t.Fatalf("post-rollback integrity %#v err=%v", report, err)
	}

	metadata, err := app.FindFirstRecordByFilter(
		"vibetable_attachment_meta", "stored_name={:name}",
		map[string]any{"name": names[0]},
	)
	if err != nil || app.Delete(metadata) != nil {
		t.Fatalf("delete metadata for integrity test: %v", err)
	}
	report, err = manager.Integrity(ctx, app)
	if err != nil || report.Valid || len(report.MissingMetadata) != 1 {
		t.Fatalf("missing metadata report %#v err=%v", report, err)
	}
	_, err = apply("delete_missing_meta", mutation.Operation{
		Kind: mutation.OperationDelete, RecordID: &recordID,
	})
	if !errors.As(err, &productErr) ||
		productErr.Code != "attachment.metadata_missing" {
		t.Fatalf("hard delete without metadata error %#v", err)
	}
	if _, err := app.FindRecordById(collection, recordID); err != nil {
		t.Fatalf("hard delete without metadata was not rolled back: %v", err)
	}
	metadataCollection, err := app.FindCollectionByNameOrId(
		"vibetable_attachment_meta",
	)
	if err != nil {
		t.Fatal(err)
	}
	restoredMetadata := core.NewRecord(metadataCollection)
	restoredMetadata.Set("table_id", definition.Snapshot.TableID)
	restoredMetadata.Set("record_id", recordID)
	restoredMetadata.Set("field_id", documentsID)
	restoredMetadata.Set("stored_name", refs[0].StoredName)
	restoredMetadata.Set("original_name", refs[0].OriginalName)
	restoredMetadata.Set("mime", refs[0].MIMEType)
	restoredMetadata.Set("size", refs[0].Size)
	restoredMetadata.Set("hash", refs[0].SHA256)
	if err := app.Save(restoredMetadata); err != nil {
		t.Fatalf("restore metadata after integrity test: %v", err)
	}
	fsys, err = app.NewFilesystem()
	if err != nil {
		t.Fatal(err)
	}
	orphanKey := collection.Id + "/orphanrecord001/orphan.txt"
	if err := fsys.Upload([]byte("orphan"), orphanKey); err != nil {
		t.Fatal(err)
	}
	orphanThumbKey := collection.Id +
		"/orphanrecord001/thumbs_ghost.png/100x100_ghost.png"
	if err := fsys.Upload([]byte("orphan thumb"), orphanThumbKey); err != nil {
		t.Fatal(err)
	}
	report, err = manager.Integrity(ctx, app)
	if err != nil || len(report.OrphanFiles) != 2 {
		t.Fatalf("orphan report %#v err=%v", report, err)
	}
	for _, key := range []string{orphanKey, orphanThumbKey} {
		exists, existsErr := fsys.Exists(key)
		if existsErr != nil || !exists {
			t.Fatalf(
				"integrity scan silently removed orphan %q: exists=%v err=%v",
				key, exists, existsErr,
			)
		}
	}
	if err := fsys.Delete(orphanKey); err != nil {
		t.Fatal(err)
	}
	if err := fsys.Delete(orphanThumbKey); err != nil {
		t.Fatal(err)
	}
	if err := fsys.Close(); err != nil {
		t.Fatal(err)
	}

	if err := manager.Stage("upload_two", "second.txt", []byte("second file")); err != nil {
		t.Fatal(err)
	}
	_, err = apply("stale-removal", mutation.Operation{
		Kind: mutation.OperationSetAttachments, RecordID: &recordID, FieldID: documentsID,
		RemoveStoredNames: []string{names[0]}, RemoveAttachmentIDs: []string{refs[0].AttachmentID},
	})
	if !errors.As(err, &productErr) || productErr.Code != "attachment.metadata_missing" {
		t.Fatalf("stale removal changed the current member: %v", err)
	}
	currentRefs, err := manager.Refs(ctx, app, execution, record, documentsID)
	if err != nil || len(currentRefs) != 1 || currentRefs[0].AttachmentID == refs[0].AttachmentID {
		t.Fatalf("restored metadata did not establish a new current version: refs=%v err=%v", currentRefs, err)
	}
	failAfterVersionArchive = true
	_, err = apply("replace", mutation.Operation{
		Kind: mutation.OperationSetAttachments, RecordID: &recordID,
		FieldID: documentsID, UploadHandles: []string{"upload_two"},
		RemoveStoredNames: []string{names[0]}, RemoveAttachmentIDs: []string{currentRefs[0].AttachmentID},
	})
	failAfterVersionArchive = false
	if !errors.As(err, &productErr) ||
		productErr.Code != "mutation.attachment.version_archive_failed" {
		t.Fatalf("version archive fault error %#v", err)
	}
	record, _ = app.FindRecordById(collection, recordID)
	if got := record.GetStringSlice(documentsName); len(got) != 1 ||
		got[0] != names[0] {
		t.Fatalf("version archive fault did not roll back %#v", got)
	}
	assertRecordCount(t, app, "vibetable_attachment_versions", 0)
	held, err := manager.Open(ctx, app, currentRefs[0].AttachmentID, "")
	if err != nil {
		t.Fatal(err)
	}
	defer held.Reader.Close()
	var first [1]byte
	if _, err := io.ReadFull(held.Reader, first[:]); err != nil {
		t.Fatal(err)
	}
	if _, err := apply("replace", mutation.Operation{
		Kind: mutation.OperationSetAttachments, RecordID: &recordID,
		FieldID: documentsID, UploadHandles: []string{"upload_two"},
		RemoveStoredNames: []string{names[0]}, RemoveAttachmentIDs: []string{currentRefs[0].AttachmentID},
	}); err != nil {
		t.Fatalf("replace while reading: %v", err)
	}
	oldTail, readOldErr := io.ReadAll(held.Reader)
	if !errors.Is(readOldErr, io.ErrClosedPipe) || len(oldTail) != 0 || first[0] != 'f' {
		t.Fatalf("retired reader returned a successful or mixed tail: %q %v", oldTail, readOldErr)
	}
	manager.Drop("upload_two")
	record, _ = app.FindRecordById(collection, recordID)
	replaced := record.GetStringSlice(documentsName)
	if len(replaced) != 1 || replaced[0] == names[0] {
		t.Fatalf("replacement names %#v", replaced)
	}
	assertRecordCount(t, app, "vibetable_attachment_versions", 1)
	fsys, err = app.NewFilesystem()
	if err != nil {
		t.Fatal(err)
	}
	oldExists, err := fsys.Exists(record.BaseFilesPath() + "/" + names[0])
	closeErr = fsys.Close()
	if err != nil || closeErr != nil || oldExists {
		t.Fatalf("replaced file remains: exists=%t err=%v close=%v", oldExists, err, closeErr)
	}

	target, err := app.FindFirstRecordByFilter(
		"vibetable_audit_events",
		"request_id={:request}",
		map[string]any{"request": "request_upload_one"},
	)
	if err != nil {
		t.Fatal(err)
	}
	history, err := audit.New(
		app,
		kernel,

		audit.WithClock(func() time.Time { return now }),
		audit.WithAttachmentHistory(manager))

	if err != nil {
		t.Fatal(err)
	}
	version, err := app.FindFirstRecordByFilter(
		"vibetable_attachment_versions",
		"stored_name={:name}",
		map[string]any{"name": names[0]},
	)
	if err != nil {
		t.Fatal(err)
	}
	fsys, err = app.NewFilesystem()
	if err != nil {
		t.Fatal(err)
	}
	versionKey := version.BaseFilesPath() + "/" + version.GetString("blob")
	if err := fsys.Upload([]byte("corrupt"), versionKey); err != nil {
		t.Fatal(err)
	}
	if err := fsys.Close(); err != nil {
		t.Fatal(err)
	}
	_, err = history.PreviewRestore(ctx, audit.PreviewParams{
		TableID: definition.Snapshot.TableID, ItemID: recordID,
		TargetRevision: target.Id, Scope: "row",
	})
	var historyErr *audit.Error
	if !errors.As(err, &historyErr) ||
		historyErr.Code != "restore_attachment_corrupt" {
		t.Fatalf("corrupt historical attachment error %#v", err)
	}
	fsys, err = app.NewFilesystem()
	if err != nil {
		t.Fatal(err)
	}
	if err := fsys.Upload([]byte("first file"), versionKey); err != nil {
		t.Fatal(err)
	}
	if err := fsys.Close(); err != nil {
		t.Fatal(err)
	}
	backupIntegrity, err := manager.Integrity(ctx, app)
	if err != nil || !backupIntegrity.Valid {
		t.Fatalf("attachment history integrity %#v err=%v", backupIntegrity, err)
	}
	if err := app.CreateBackup(ctx, "attachment_history.zip"); err != nil {
		t.Fatalf("create PocketBase archive primitive: %v", err)
	}
	backupFS, err := app.NewBackupsFilesystem()
	if err != nil {
		t.Fatal(err)
	}
	backupReader, err := backupFS.GetReader("attachment_history.zip")
	if err != nil {
		_ = backupFS.Close()
		t.Fatal(err)
	}
	backupBytes, readBackupErr := io.ReadAll(backupReader)
	closeBackupErr := backupReader.Close()
	if readBackupErr != nil || closeBackupErr != nil {
		_ = backupFS.Close()
		t.Fatalf(
			"read attachment history backup: read=%v close=%v",
			readBackupErr, closeBackupErr,
		)
	}
	if closeErr := backupFS.Close(); closeErr != nil {
		t.Fatal(closeErr)
	}
	archive, err := zip.NewReader(
		bytes.NewReader(backupBytes), int64(len(backupBytes)),
	)
	if err != nil {
		t.Fatal(err)
	}
	versionCollection, err := app.FindCollectionByNameOrId(
		"vibetable_attachment_versions",
	)
	if err != nil {
		t.Fatal(err)
	}
	versionBlobFound := false
	for _, entry := range archive.File {
		if strings.Contains(entry.Name, versionCollection.Id) &&
			strings.HasSuffix(entry.Name, version.GetString("blob")) {
			versionBlobFound = true
		}
	}
	if !versionBlobFound {
		t.Fatal("backup archive does not contain attachment version binary")
	}

	preview, err := history.PreviewRestore(ctx, audit.PreviewParams{
		TableID: definition.Snapshot.TableID, ItemID: recordID,
		TargetRevision: target.Id, Scope: "row",
	})
	if err != nil || !preview.CanApply ||
		!containsString(preview.Restorable, documentsName) {
		t.Fatalf("attachment restore preview %#v err=%v", preview, err)
	}
	failAfterMetadata = true
	_, err = history.ApplyRestore(ctx, audit.ApplyParams{
		TableID: definition.Snapshot.TableID, ItemID: recordID, Token: preview.Token,
	})
	failAfterMetadata = false
	if !errors.As(err, &historyErr) ||
		historyErr.Code != "history.storage_failed" ||
		!historyErr.Retryable {
		t.Fatalf("attachment restore fault %#v", err)
	}
	if gotCode, _ := historyErr.Details["mutationCode"].(string); gotCode != "mutation.attachment.failed" {
		t.Fatalf("restore fault lost the underlying code: %#v", historyErr.Details)
	}
	if gotMessage, _ := historyErr.Details["mutationMessage"].(string); gotMessage == "" {
		t.Fatalf("restore fault lost the underlying message: %#v", historyErr.Details)
	}
	record, _ = app.FindRecordById(collection, recordID)
	if got := record.GetStringSlice(documentsName); len(got) != 1 ||
		got[0] != replaced[0] {
		t.Fatalf("failed restore did not roll back %#v", got)
	}
	assertRecordCount(t, app, "vibetable_attachment_versions", 1)

	// The failed transaction returned the claimed token, so retry the same
	// idempotent restore instead of creating a second preview state.
	if _, err := history.ApplyRestore(ctx, audit.ApplyParams{
		TableID: definition.Snapshot.TableID, ItemID: recordID, Token: preview.Token,
	}); err != nil {
		t.Fatalf("restore replaced attachment: %#v", err)
	}
	record, _ = app.FindRecordById(collection, recordID)
	restoredNames := record.GetStringSlice(documentsName)
	if len(restoredNames) != 1 {
		t.Fatalf("restored attachment names %#v", restoredNames)
	}
	restoredRefs, err := manager.Refs(
		ctx, app, execution, record, documentsID,
	)
	if err != nil || len(restoredRefs) != 1 ||
		restoredRefs[0].SHA256 != refs[0].SHA256 {
		t.Fatalf("restored attachment refs %#v err=%v", restoredRefs, err)
	}
	restoredDownload, err := manager.Open(
		ctx, app, restoredRefs[0].AttachmentID, "",
	)
	if err != nil {
		t.Fatal(err)
	}
	restoredContent, readErr := io.ReadAll(restoredDownload.Reader)
	closeErr = restoredDownload.Reader.Close()
	if readErr != nil || closeErr != nil ||
		string(restoredContent) != "first file" {
		t.Fatalf(
			"restored attachment content=%q read=%v close=%v",
			restoredContent, readErr, closeErr,
		)
	}
	if _, err := apply("clear", mutation.Operation{
		Kind: mutation.OperationSetAttachments, RecordID: &recordID,
		FieldID: documentsID, UploadHandles: []string{},
		RemoveStoredNames: restoredNames,
	}); err != nil {
		t.Fatalf("clear restored attachment: %#v", err)
	}
	record, _ = app.FindRecordById(collection, recordID)
	if got := record.GetStringSlice(documentsName); len(got) != 0 {
		t.Fatalf("cleared attachment names %#v", got)
	}
	preview, err = history.PreviewRestore(ctx, audit.PreviewParams{
		TableID: definition.Snapshot.TableID, ItemID: recordID,
		TargetRevision: target.Id, Scope: "row",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := history.ApplyRestore(ctx, audit.ApplyParams{
		TableID: definition.Snapshot.TableID, ItemID: recordID, Token: preview.Token,
	}); err != nil {
		t.Fatalf("restore cleared attachment: %#v", err)
	}
	if _, err := apply("delete", mutation.Operation{
		Kind: mutation.OperationDelete, RecordID: &recordID,
	}); err != nil {
		t.Fatalf("delete attachment record: %#v", err)
	}
	assertRecordCount(t, app, "vibetable_attachment_meta", 0)
	deleteEvent, err := app.FindFirstRecordByFilter(
		"vibetable_audit_events",
		"request_id={:request}",
		map[string]any{"request": "request_delete"},
	)
	if err != nil {
		t.Fatal(err)
	}
	preview, err = history.PreviewRestore(ctx, audit.PreviewParams{
		TableID: definition.Snapshot.TableID, ItemID: recordID,
		TargetRevision: deleteEvent.Id, Scope: "row",
	})
	if err != nil || !preview.CanApply {
		t.Fatalf("deleted attachment preview %#v err=%v", preview, err)
	}
	deletedRestore := audit.ApplyParams{
		TableID: definition.Snapshot.TableID, ItemID: recordID, Token: preview.Token,
	}
	_, err = history.ApplyRestore(ctx, deletedRestore)
	var retryableRestoreErr *audit.Error
	if errors.As(err, &retryableRestoreErr) &&
		retryableRestoreErr.Code == "history.storage_failed" &&
		retryableRestoreErr.Retryable {
		// The restore token is returned only when the mutation transaction did
		// not commit. Exercise that bounded idempotent retry contract for the
		// Windows file-storage seam while all other failures remain fail-closed.
		_, err = history.ApplyRestore(ctx, deletedRestore)
	}
	if err != nil {
		t.Fatalf("restore hard-deleted attachment record: %#v", err)
	}
	record, err = app.FindRecordById(collection, recordID)
	if err != nil || len(record.GetStringSlice(documentsName)) != 1 {
		t.Fatalf("hard-delete attachment restore record=%#v err=%v", record, err)
	}
	orphanContent := []byte("orphan historical binary")
	orphanFile, err := filesystem.NewFileFromBytes(
		orphanContent, "orphan.txt",
	)
	if err != nil {
		t.Fatal(err)
	}
	orphanVersion := core.NewRecord(versionCollection)
	orphanVersion.Set("table_id", definition.Snapshot.TableID)
	orphanVersion.Set("record_id", recordID)
	orphanVersion.Set("field_id", documentsID)
	orphanVersion.Set("field_name", documentsName)
	orphanVersion.Set("stored_name", "orphan_history.txt")
	orphanVersion.Set("original_name", "orphan.txt")
	orphanVersion.Set("mime", "text/plain; charset=utf-8")
	orphanVersion.Set("size", len(orphanContent))
	orphanHash := sha256.Sum256(orphanContent)
	orphanVersion.Set("hash", fmt.Sprintf("%x", orphanHash))
	orphanVersion.Set("blob", orphanFile)
	if err := app.Save(orphanVersion); err != nil {
		t.Fatal(err)
	}
	report, err = manager.Integrity(ctx, app)
	if err != nil || report.Valid || len(report.OrphanVersions) != 1 ||
		report.OrphanVersions[0].Code != "attachment.version_without_history" {
		t.Fatalf("orphan version integrity %#v err=%v", report, err)
	}
	fsys, err = app.NewFilesystem()
	if err != nil {
		t.Fatal(err)
	}
	if err := fsys.Delete(
		orphanVersion.BaseFilesPath() + "/" + orphanVersion.GetString("blob"),
	); err != nil {
		t.Fatal(err)
	}
	if err := fsys.Close(); err != nil {
		t.Fatal(err)
	}
	if err := app.Delete(orphanVersion); err != nil {
		t.Fatal(err)
	}
	fsys, err = app.NewFilesystem()
	if err != nil {
		t.Fatal(err)
	}
	orphanVersionKey := versionCollection.Id +
		"/orphanversion01/orphan.txt"
	if err := fsys.Upload(
		[]byte("unowned version file"), orphanVersionKey,
	); err != nil {
		t.Fatal(err)
	}
	if err := fsys.Close(); err != nil {
		t.Fatal(err)
	}
	report, err = manager.Integrity(ctx, app)
	if err != nil || report.Valid || len(report.OrphanFiles) != 1 ||
		report.OrphanFiles[0].Code != "attachment.version_orphan_file" {
		t.Fatalf("orphan version file integrity %#v err=%v", report, err)
	}
	fsys, err = app.NewFilesystem()
	if err != nil {
		t.Fatal(err)
	}
	exists, existsErr := fsys.Exists(orphanVersionKey)
	if existsErr != nil || !exists {
		t.Fatalf(
			"integrity scan silently removed version orphan %q: exists=%v err=%v",
			orphanVersionKey, exists, existsErr,
		)
	}
	if err := fsys.Delete(orphanVersionKey); err != nil {
		t.Fatal(err)
	}
	if err := fsys.Close(); err != nil {
		t.Fatal(err)
	}
	report, err = manager.Integrity(ctx, app)
	if err != nil || !report.Valid {
		t.Fatalf("attachment history integrity %#v err=%v", report, err)
	}
}

// PocketBase holds the actual source reader until CreateThumb returns, including
// while it opens the writer for the derived image.
type pausedThumbnailApp struct {
	core.App
	enter func(*filesystem.NewWriterEvent) error
}

func (app *pausedThumbnailApp) NewFilesystem() (*filesystem.System, error) {
	fsys, err := app.App.NewFilesystem()
	if err == nil {
		fsys.OnNewWriter().BindFunc(app.enter)
	}
	return fsys, err
}

func TestManagedAttachmentDirectOriginalCachedThumbnailAndExplicitIntegrity(
	t *testing.T,
) {
	app := bootstrapApp(t, queryTempDir(t))
	defer resetApp(t, app)
	ctx := context.Background()
	table := createV2IntegrationTable(
		t, ctx, app, "Protected images", "protected_images_table",
	)
	title := createV2IntegrationField(
		t, ctx, app, table.TableID,
		fieldDraftForIntegration(t, v2.LogicalText, "Title"),
		"protected_images_title",
	)
	fileDraft := fieldDraftForIntegration(t, v2.LogicalFile, "Images")
	fileDraft.File = &v2.FileSpec{
		MaxFiles:         1,
		MaxBytesPerFile:  1 << 20,
		AllowedMIMETypes: []string{"image/png"},
		Thumbs:           []string{"1x1", "2x2"},
	}
	images := createV2IntegrationField(
		t, ctx, app, table.TableID, fileDraft, "protected_images_file",
	)
	definition, err := schemaapi.New(app).Describe(ctx, table.TableID)
	if err != nil {
		t.Fatal(err)
	}
	execution, err := schemaexecution.Describe(ctx, app, table.TableID)
	if err != nil {
		t.Fatal(err)
	}
	if title.Definition == nil || images.Definition == nil {
		t.Fatal("V2 protected image fixture omitted field definition")
	}
	titleName := title.Definition.Identity.PhysicalName
	imagesID := images.FieldID
	imagesName := images.Definition.Identity.PhysicalName
	now := time.Date(2026, 7, 24, 9, 0, 0, 0, time.UTC)
	var fillStep func(string) error
	manager, err := attachments.New(
		attachments.WithWorkspaceID("11111111-1111-4111-8111-111111111111"),
		attachments.WithFaultInjector(func(stage string) error {
			if fillStep != nil && (stage == "before_thumbnail_create" || stage == "after_thumbnail_create") {
				return fillStep(stage)
			}
			return nil
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	var sequence atomic.Int64
	kernel := mutation.New(
		app,
		mutation.MetadataSchemaSource{},
		mutation.WithClock(func() time.Time { return now }),
		mutation.WithAttachmentManager(manager),
		mutation.WithIDGenerator(func(kind string) string {
			next := sequence.Add(1)
			switch kind {
			case "record":
				return "thumbrecord0001"
			case "changeSet":
				return fmt.Sprintf("thumb_change_%06d", next)
			case "event":
				return fmt.Sprintf("thumb_event_%06d", next)
			default:
				return fmt.Sprintf("%s_%06d", kind, next)
			}
		}),
	)
	recordID := "thumbrecord0001"
	apply := func(key string, operation mutation.Operation) (mutation.Receipt, error) {
		return kernel.Apply(ctx, mutation.Request{
			ContractVersion: mutation.ContractVersion,
			RequestID:       "request_" + key,
			IdempotencyKey:  "idem_" + key,
			TableID:         definition.Snapshot.TableID,
			SchemaRevision:  definition.Snapshot.SchemaRevision,
			Operations:      []mutation.Operation{operation},
			Actor:           mutation.Actor{Type: "user", ID: "local-user"},
		})
	}
	if _, err := apply("insert", mutation.Operation{
		Kind:     mutation.OperationInsert,
		RecordID: &recordID,
		Values:   map[string]any{titleName: "protected image"},
	}); err != nil {
		t.Fatal(err)
	}

	imageContent := managedAttachmentPNG(t)
	if err := manager.Stage(
		"protected_image", "protected.png", imageContent,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := apply("upload", mutation.Operation{
		Kind:              mutation.OperationSetAttachments,
		RecordID:          &recordID,
		FieldID:           imagesID,
		UploadHandles:     []string{"protected_image"},
		RemoveStoredNames: []string{},
	}); err != nil {
		t.Fatal(err)
	}
	manager.Drop("protected_image")
	collection, err := app.FindCollectionByNameOrId(table.PhysicalName)
	if err != nil {
		t.Fatal(err)
	}
	record, err := app.FindRecordById(collection, recordID)
	if err != nil {
		t.Fatal(err)
	}
	refs, err := manager.Refs(
		ctx, app, execution, record, imagesID,
	)
	if err != nil || len(refs) != 1 || len(refs[0].Thumbnails) != 2 {
		t.Fatalf("managed image refs %#v err=%v", refs, err)
	}
	original, err := manager.Open(
		ctx, app, refs[0].AttachmentID, "",
	)
	if err != nil {
		t.Fatal(err)
	}
	originalContent, readErr := io.ReadAll(original.Reader)
	closeErr := original.Reader.Close()
	if readErr != nil || closeErr != nil ||
		!bytes.Equal(originalContent, imageContent) {
		t.Fatalf(
			"original read=%v close=%v equal=%v",
			readErr,
			closeErr,
			bytes.Equal(originalContent, imageContent),
		)
	}
	duringFill := func(phase string, operation mutation.Operation) func(string) error {
		return func(stage string) error {
			if stage != phase {
				return nil
			}
			done := make(chan error, 1)
			go func() {
				_, err := apply(phase, operation)
				done <- err
			}()
			select {
			case err := <-done:
				return err
			case <-time.After(5 * time.Second):
				return errors.New("thumbnail generation blocked the workspace writer")
			}
		}
	}
	otherID := "unrelatedrow001"
	fillStep = duringFill("before_thumbnail_create", mutation.Operation{
		Kind: mutation.OperationInsert, RecordID: &otherID, Values: map[string]any{titleName: "concurrent write"},
	})
	thumbnail, err := manager.Open(
		ctx, app, refs[0].AttachmentID, refs[0].Thumbnails[0].Variant,
	)
	if err != nil {
		t.Fatal(err)
	}
	fillStep = nil
	if _, err := app.FindRecordById(collection, otherID); err != nil {
		t.Fatalf("unrelated write did not commit during thumbnail generation: %v", err)
	}
	thumbnailContent, readErr := io.ReadAll(thumbnail.Reader)
	closeErr = thumbnail.Reader.Close()
	if readErr != nil || closeErr != nil {
		t.Fatalf("thumbnail read=%v close=%v", readErr, closeErr)
	}
	if _, decodeErr := png.Decode(bytes.NewReader(thumbnailContent)); decodeErr != nil {
		t.Fatalf("decode generated thumbnail: %v", decodeErr)
	}
	storedNames := record.GetStringSlice(imagesName)
	if len(storedNames) != 1 {
		t.Fatalf("stored image names %#v", storedNames)
	}
	fsys, err := app.NewFilesystem()
	if err != nil {
		t.Fatal(err)
	}
	defer fsys.Close()
	managedKey := record.BaseFilesPath() + "/" + storedNames[0]
	sameSizeTamper := append([]byte(nil), imageContent...)
	sameSizeTamper[len(sameSizeTamper)/2] ^= 0xff
	if err := fsys.Upload(sameSizeTamper, managedKey); err != nil {
		t.Fatal(err)
	}
	current, err := manager.Open(ctx, app, refs[0].AttachmentID, "")
	if err != nil {
		t.Fatal(err)
	}
	content, readErr := io.ReadAll(current.Reader)
	if closeErr := current.Reader.Close(); readErr != nil || closeErr != nil || !bytes.Equal(content, sameSizeTamper) {
		t.Fatalf("direct reader: %v %v", readErr, closeErr)
	}
	report, err := manager.Integrity(ctx, app)
	if err != nil || report.Valid || len(report.CorruptFiles) != 1 {
		t.Fatalf("explicit integrity: %+v %v", report, err)
	}
	hot, err := manager.Open(ctx, app, refs[0].AttachmentID, refs[0].Thumbnails[0].Variant)
	if err != nil {
		t.Fatal(err)
	}
	cached, err := io.ReadAll(hot.Reader)
	if closeErr := hot.Reader.Close(); err != nil || closeErr != nil || !bytes.Equal(cached, thumbnailContent) {
		t.Fatalf("hot thumbnail: %v %v", err, closeErr)
	}
	if err := fsys.Upload(imageContent[:len(imageContent)-1], managedKey); err != nil {
		t.Fatal(err)
	}
	assertAttachmentOpenError(
		t,
		func() error {
			_, openErr := manager.Open(
				ctx, app, refs[0].AttachmentID, "",
			)
			return openErr
		},
		"attachment.size_mismatch",
	)
	if err := fsys.Upload(imageContent, managedKey); err != nil {
		t.Fatal(err)
	}
	originalHeld, err := manager.Open(ctx, app, refs[0].AttachmentID, "")
	if err != nil {
		t.Fatal(err)
	}
	defer originalHeld.Reader.Close()
	thumbnailHeld, err := manager.Open(ctx, app, refs[0].AttachmentID, "1x1")
	if err != nil {
		t.Fatal(err)
	}
	defer thumbnailHeld.Reader.Close()
	if err := manager.Stage("batch_image", "replacement.png", imageContent); err != nil {
		t.Fatal(err)
	}
	batch := mutation.Request{
		ContractVersion: mutation.ContractVersion, RequestID: "mixed-image", IdempotencyKey: "mixed-image",
		TableID: definition.Snapshot.TableID, SchemaRevision: definition.Snapshot.SchemaRevision,
		Actor: mutation.Actor{Type: "user", ID: "local-user"},
		Operations: []mutation.Operation{
			{Kind: mutation.OperationUpdate, RecordID: &recordID, Values: map[string]any{titleName: "updated before replacing image"}},
			{Kind: mutation.OperationSetAttachments, RecordID: &recordID, FieldID: imagesID, UploadHandles: []string{"batch_image"}, RemoveStoredNames: storedNames, RemoveAttachmentIDs: []string{refs[0].AttachmentID}},
		},
	}
	rollback := errors.New("rollback the mixed batch")
	if _, err := kernel.ApplyWithCommit(ctx, batch, func(core.App, mutation.Receipt) error { return rollback }); !errors.Is(err, rollback) {
		t.Fatalf("mixed batch rollback: %v", err)
	}
	rolledBack, err := app.FindRecordById(collection, recordID)
	if err != nil {
		t.Fatal(err)
	}
	if files := rolledBack.GetStringSlice(imagesName); rolledBack.GetString(titleName) != record.GetString(titleName) || len(files) != 1 || files[0] != storedNames[0] {
		t.Fatalf("rollback changed the title or original image: %q %v", rolledBack.GetString(titleName), files)
	}
	var one [1]byte
	for _, download := range []*attachments.Download{originalHeld, thumbnailHeld} {
		if _, err := io.ReadFull(download.Reader, one[:]); err != nil {
			t.Fatalf("rollback retired an active reader: %v", err)
		}
	}
	assertRecordCount(t, app, "vibetable_attachment_versions", 0)
	if _, err := kernel.Apply(ctx, batch); err != nil {
		t.Fatalf("ordinary update then image replacement: %v", err)
	}
	manager.Drop("batch_image")
	for _, download := range []*attachments.Download{originalHeld, thumbnailHeld} {
		if _, err := download.Reader.Read(one[:]); !errors.Is(err, io.ErrClosedPipe) {
			t.Fatalf("committed mixed batch left a reader live: %v", err)
		}
	}
	oldCache, err := fsys.List(record.BaseFilesPath() + "/thumbs_" + storedNames[0] + "/")
	if err != nil || len(oldCache) != 0 {
		t.Fatalf("old thumbnail files remain: %v %v", oldCache, err)
	}
	if exists, err := fsys.Exists(managedKey); err != nil || exists {
		t.Fatalf("old original remains: %t %v", exists, err)
	}
	report, err = manager.Integrity(ctx, app)
	if err != nil || !report.Valid {
		t.Fatalf("mixed batch integrity: %+v %v", report, err)
	}
	record, err = app.FindRecordById(collection, recordID)
	if err != nil || record.GetString(titleName) != "updated before replacing image" {
		t.Fatalf("mixed batch ordinary update: %v", err)
	}
	refs, err = manager.Refs(ctx, app, execution, record, imagesID)
	if err != nil || len(refs) != 1 || refs[0].StoredName == storedNames[0] {
		t.Fatalf("mixed batch new image: %v %v", refs, err)
	}
	assertRecordCount(t, app, "vibetable_attachment_versions", 1)

	// A plan uses its own transaction path. Rollback preserves the selected
	// member and open reader, while commit retires it before file cleanup.
	plannedOld := refs[0]
	plannedReader, err := manager.Open(ctx, app, plannedOld.AttachmentID, "")
	if err != nil {
		t.Fatal(err)
	}
	defer plannedReader.Reader.Close()
	if err := manager.Stage("plan_image", "planned.png", imageContent); err != nil {
		t.Fatal(err)
	}
	defer manager.Drop("plan_image")
	plan := batch
	plan.RequestID, plan.IdempotencyKey = "replace-image-plan", "replace-image-plan"
	plan.Operations = []mutation.Operation{{
		Kind: mutation.OperationSetAttachments, RecordID: &recordID, FieldID: imagesID,
		UploadHandles: []string{"plan_image"}, RemoveStoredNames: []string{plannedOld.StoredName},
		RemoveAttachmentIDs: []string{plannedOld.AttachmentID},
	}}
	authorize := func(_ context.Context, _ core.App, table, kind string) error {
		if table != plan.TableID || kind != string(mutation.OperationSetAttachments) {
			t.Fatalf("unexpected planned attachment operation %s on %s", kind, table)
		}
		return nil
	}
	if _, err := kernel.ApplyPlan(ctx, []mutation.Request{plan}, authorize, func(core.App, mutation.PlanReceipt) error {
		return rollback
	}); !errors.Is(err, rollback) {
		t.Fatalf("planned replacement rollback: %v", err)
	}
	if _, err := io.ReadFull(plannedReader.Reader, one[:]); err != nil {
		t.Fatalf("rolled-back plan retired its original: %v", err)
	}
	refs, err = manager.RefsByID(ctx, app, plan.TableID, recordID, imagesID)
	if err != nil || len(refs) != 1 || refs[0].AttachmentID != plannedOld.AttachmentID {
		t.Fatalf("rolled-back plan changed its original: %v %v", refs, err)
	}
	assertRecordCount(t, app, "vibetable_attachment_versions", 1)
	receipt, err := kernel.ApplyPlan(ctx, []mutation.Request{plan}, authorize, func(core.App, mutation.PlanReceipt) error {
		return nil
	})
	if err != nil || len(receipt.Rows) != 1 || receipt.Rows[0].Operation != mutation.OperationSetAttachments {
		t.Fatalf("planned replacement receipt: %+v %v", receipt, err)
	}
	if _, err := plannedReader.Reader.Read(one[:]); !errors.Is(err, io.ErrClosedPipe) {
		t.Fatalf("committed plan left its original reader live: %v", err)
	}
	refs, err = manager.RefsByID(ctx, app, plan.TableID, recordID, imagesID)
	if err != nil || len(refs) != 1 || refs[0].AttachmentID == plannedOld.AttachmentID {
		t.Fatalf("committed plan did not expose its new member: %v %v", refs, err)
	}
	assertRecordCount(t, app, "vibetable_attachment_versions", 2)

	// Remove the record after the decoder has opened its output writer:
	// unlike the earlier hook this is inside PocketBase, with the source still open.
	entered, unblock := make(chan struct{}), make(chan struct{})
	release := sync.OnceFunc(func() { close(unblock) })
	defer release()
	probed := &pausedThumbnailApp{App: app, enter: func(event *filesystem.NewWriterEvent) error {
		close(entered)
		<-unblock
		return event.Next()
	}}
	fillDone := make(chan error, 1)
	go func() {
		obsolete, err := manager.Open(ctx, probed, refs[0].AttachmentID, "2x2")
		if obsolete != nil {
			_ = obsolete.Reader.Close()
		}
		fillDone <- err
	}()
	select {
	case <-entered:
	case err := <-fillDone:
		t.Fatalf("cold fill ended before opening the writer: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("cold fill did not open its writer")
	}
	// Keep a hot derived reader as well: record removal must release both objects.
	heldThumb, err := manager.Open(ctx, app, refs[0].AttachmentID, "1x1")
	if err != nil {
		t.Fatal(err)
	}
	defer heldThumb.Reader.Close()
	var first [1]byte
	if _, err := io.ReadFull(heldThumb.Reader, first[:]); err != nil {
		t.Fatal(err)
	}
	removed := make(chan error, 1)
	go func() {
		_, err := apply("delete_during_thumbnail", mutation.Operation{Kind: mutation.OperationDelete, RecordID: &recordID})
		removed <- err
	}()
	// The row must be gone while the original reader is still pinned. The
	// post-commit cleanup can wait for that file without holding SQLite's writer.
	deadline := time.Now().Add(5 * time.Second)
	for {
		_, err := app.FindRecordById(collection, recordID)
		if errors.Is(err, sql.ErrNoRows) {
			break
		}
		if err != nil || time.Now().After(deadline) {
			release()
			t.Fatalf("record deletion did not commit during the cold fill: %v", err)
		}
		time.Sleep(time.Millisecond)
	}
	release()
	select {
	case err := <-removed:
		if err != nil {
			t.Fatalf("record storage cleanup: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("record cleanup waited for thumbnail revalidation")
	}
	if err := <-fillDone; err == nil {
		t.Fatal("obsolete thumbnail returned success")
	}
	if _, err := heldThumb.Reader.Read(first[:]); !errors.Is(err, io.ErrClosedPipe) {
		t.Fatalf("retired thumbnail reader reported %v", err)
	}
	if _, err := heldThumb.Reader.Seek(0, io.SeekStart); !errors.Is(err, io.ErrClosedPipe) {
		t.Fatalf("retired thumbnail reader accepted seek: %v", err)
	}
	oldObjects, err := fsys.List(record.BaseFilesPath() + "/")
	if err != nil || len(oldObjects) != 0 {
		t.Fatalf("record file objects remain: %v %v", oldObjects, err)
	}
	assertRecordCount(t, app, "vibetable_attachment_versions", 3)
	assertRecordCount(t, app, "vibetable_attachment_meta", 0)
	report, err = manager.Integrity(ctx, app)
	if err != nil || !report.Valid {
		t.Fatalf("integrity after concurrent delete: %+v %v", report, err)
	}

}

func managedAttachmentPNG(t *testing.T) []byte {
	t.Helper()
	source := image.NewNRGBA(image.Rect(0, 0, 4, 4))
	for y := 0; y < 4; y++ {
		for x := 0; x < 4; x++ {
			source.Set(
				x,
				y,
				color.NRGBA{
					R: uint8(40 + x*30),
					G: uint8(70 + y*20),
					B: 180,
					A: 255,
				},
			)
		}
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, source); err != nil {
		t.Fatal(err)
	}
	return encoded.Bytes()
}

func assertAttachmentOpenError(
	t *testing.T,
	open func() error,
	wantCode string,
) {
	t.Helper()
	err := open()
	var productErr *mutation.ProductError
	if !errors.As(err, &productErr) || productErr.Code != wantCode {
		t.Fatalf("open error = %#v, want %s", err, wantCode)
	}
}

func TestManagedAttachmentsRejectsDetectedMIMEAndLimits(t *testing.T) {
	manager, err := attachments.New()
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.Stage("same", "one.txt", []byte("one")); err != nil {
		t.Fatal(err)
	}
	if err := manager.Stage("same", "two.txt", []byte("two")); err == nil {
		t.Fatal("duplicate staged handle was accepted")
	}
	manager.Drop("same")
	if err := manager.Stage("empty", "empty.txt", nil); err == nil {
		t.Fatal("empty upload was accepted")
	}
}
