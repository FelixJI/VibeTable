package metadata

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemacore"
	"github.com/vibetable/vibetable/sidecar/internal/schemaerror"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

// DocumentTableSource records the selection shown at confirmation. It never
// supplies cell values or OS paths to open. Those come from file history.
type DocumentTableSource struct {
	Language string              `json:"language"`
	Items    []DocumentTableItem `json:"items"`
}

type DocumentTableItem struct {
	DocumentID         string `json:"documentId"`
	ExpectedPath       string `json:"expectedPath"`
	ExpectedRevisionID string `json:"expectedRevisionId"`
	VersionLabel       string `json:"versionLabel"`
}

type DocumentLookup func(context.Context, string) (filehistory.FileDocumentSummary, error)

func (source DocumentTableSource) Valid() bool {
	if source.Language != "zh-CN" && source.Language != "en-US" || len(source.Items) == 0 || len(source.Items) > 100 {
		return false
	}
	seen := make(map[string]bool, len(source.Items))
	for _, item := range source.Items {
		if !contentDocumentID.MatchString(item.DocumentID) || seen[item.DocumentID] || !contentDocumentID.MatchString(item.ExpectedRevisionID) ||
			strings.TrimSpace(item.ExpectedPath) == "" || len(item.ExpectedPath) > 5000 || item.VersionLabel == "" {
			return false
		}
		seen[item.DocumentID] = true
	}
	return true
}

func documentTableError(code, message string) error {
	return &schemaerror.ProductError{Code: "schema.table." + code, Path: "documentSource", Message: message}
}

// CreateDocumentTable runs under the workspace business gate. The metadata
// transaction owns the one durable receipt for the new table, rows and pins.
// Look up the receipt first: a later file update must not invalidate a replay.
func (s *ContentService) CreateDocumentTable(ctx context.Context, intent v2.TableCreateIntent, source DocumentTableSource, lookup DocumentLookup) (v2.TableCreateReceipt, error) {
	const method = "schema.table.create"
	key := intent.OperationID
	if lookup == nil || !source.Valid() || validateIdempotencyKey(key) != nil || intent.SourceTableID != "" || intent.CopyViews != nil || intent.CopyRecords != nil {
		return v2.TableCreateReceipt{}, documentTableError("document_source_invalid", "Choose up to 100 distinct documents.")
	}
	binding, err := contentRequestHash(method, struct {
		Intent v2.TableCreateIntent `json:"intent"`
		Source DocumentTableSource  `json:"documentSource"`
	}{intent, source})
	if err != nil {
		return v2.TableCreateReceipt{}, err
	}
	receipt, err := executeIdempotent(s.store, ctx, key, binding, func(tx core.App) (v2.TableCreateReceipt, []metadataChange, error) {
		return s.createDocumentRows(ctx, tx, intent, source, lookup)
	}, func(*v2.TableCreateReceipt, string, []string) {}, func(*v2.TableCreateReceipt) {}, func() error {
		return writecoordinator.ReplayedBusinessWrite(ctx, method, key)
	})
	if err != nil && err != writecoordinator.ErrBusinessReplay {
		err = writecoordinator.ClassifyPocketBaseTransactionError(ctx, s.store.app, err)
		if !errors.Is(err, writecoordinator.ErrExternalCommitted) && IsError(err, "metadata.idempotency_conflict") {
			return v2.TableCreateReceipt{}, &schemaerror.ProductError{Code: "schema.table.operation_conflict", Path: "operationId", Message: "This operation already used another selection."}
		}
		return v2.TableCreateReceipt{}, err
	}
	return receipt, err
}

func (s *ContentService) createDocumentRows(ctx context.Context, tx core.App, intent v2.TableCreateIntent, source DocumentTableSource, lookup DocumentLookup) (v2.TableCreateReceipt, []metadataChange, error) {
	columns := []string{"文件名", "登记路径", "登记版本", "备注"}
	if source.Language == "en-US" {
		columns = []string{"File name", "Recorded path", "Recorded version", "Notes"}
	}
	rows := make([][]string, len(source.Items))
	for i, item := range source.Items {
		doc, err := lookup(ctx, item.DocumentID)
		if ctx.Err() != nil {
			return v2.TableCreateReceipt{}, nil, ctx.Err()
		}
		if err != nil || doc.Status != filehistory.DocumentActive || doc.DocumentID != item.DocumentID ||
			doc.RelativePath != item.ExpectedPath || doc.EffectiveRevisionID != item.ExpectedRevisionID || ledgerVersion(doc) != item.VersionLabel {
			return v2.TableCreateReceipt{}, nil, documentTableError("document_source_changed", "A selected document or revision changed. Review the selection again.")
		}
		rows[i] = []string{doc.DisplayName, doc.RelativePath, item.VersionLabel}
	}
	lifecycle, err := schemacore.NewTableLifecycle(tx)
	if err != nil {
		return v2.TableCreateReceipt{}, nil, err
	}
	// The reverse lookup and relation pickers need to distinguish identical
	// leaf names from different project directories.
	const recordedPath = 1
	receipt, records, err := lifecycle.CreateTextTable(ctx, intent, columns, rows, recordedPath)
	if err != nil {
		return v2.TableCreateReceipt{}, nil, err
	}
	changes := make([]metadataChange, 0, len(records))
	for i, recordID := range records {
		item := source.Items[i]
		link := workbench.RecordDocumentLink{
			ContractVersion: "1.0", LinkId: s.store.newID("link"), TableId: receipt.TableID, RecordId: recordID,
			DocumentId: item.DocumentID, RevisionId: &item.ExpectedRevisionID, Role: "source",
		}
		if err := s.validateLinkTarget(ctx, tx, link, nil); err != nil {
			if ctx.Err() != nil {
				return v2.TableCreateReceipt{}, nil, ctx.Err()
			}
			var content *ContentError
			if errors.As(err, &content) && (content.Code == "record_document_link.document_lookup_failed" || content.Code == "record_document_link.document_missing") {
				return v2.TableCreateReceipt{}, nil, documentTableError("document_pin_unavailable", "A selected revision cannot be linked. Check the document and its type.")
			}
			return v2.TableCreateReceipt{}, nil, err
		}
		_, change, err := s.replace(tx, NamespaceRecordDocumentLinks, link.LinkId, link, "", "record_document_link.edit_conflict")
		if err != nil {
			return v2.TableCreateReceipt{}, nil, err
		}
		changes = append(changes, change)
	}
	return receipt, changes, ctx.Err()
}

func ledgerVersion(doc filehistory.FileDocumentSummary) string {
	switch {
	case doc.FormalVersion != nil:
		return fmt.Sprintf("V%d", *doc.FormalVersion)
	case doc.RevisionOrdinal > 0:
		return fmt.Sprintf("r%d", doc.RevisionOrdinal)
	case doc.LocalSequence != nil && *doc.LocalSequence > 0:
		return fmt.Sprintf("p%d", *doc.LocalSequence)
	default:
		return ""
	}
}
