package pluginstore

import (
	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	"github.com/vibetable/vibetable/sidecar/internal/transactionrules"
)

// TransactionResult is the durable terminal result in a transaction.result audit event.
type TransactionResult struct {
	Contract       string                       `json:"contract"`
	WorkspaceID    string                       `json:"workspaceId"`
	InstallationID string                       `json:"installationId"`
	RequestID      string                       `json:"requestId"`
	Status         string                       `json:"status"`
	NewIDs         map[string]map[string]string `json:"newIds"`
	Receipt        mutation.PlanReceipt         `json:"receipt"`
}

// ValidFor verifies the workspace, installation, request and the complete applied receipt.
func (result TransactionResult) ValidFor(workspace, installation, request string) bool {
	if result.Contract != transactionrules.Contract || result.WorkspaceID != workspace || result.InstallationID != installation || result.RequestID != request || result.Status != "applied" || result.Receipt.Status != "applied" || result.Receipt.ChangeSetID == "" || len(result.Receipt.Rows) == 0 || len(result.Receipt.EmittedEvents) == 0 {
		return false
	}
	for _, row := range result.Receipt.Rows {
		if row.TableID == "" || row.RecordID == "" || row.Revision == "" || row.Digest == "" || result.Receipt.Revisions[row.TableID] == "" {
			return false
		}
	}
	return true
}
