package attachments

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"strings"
	"unicode"
)

const ContractVersion = "2.0"

type Thumbnail struct {
	Variant string `json:"variant"`
}

type Ref struct {
	ContractVersion string      `json:"contractVersion"`
	TableID         string      `json:"tableId"`
	RecordID        string      `json:"recordId"`
	FieldID         string      `json:"fieldId"`
	StoredName      string      `json:"storedName"`
	OriginalName    string      `json:"originalName"`
	MIMEType        string      `json:"mimeType"`
	Size            int64       `json:"size"`
	SHA256          string      `json:"sha256"`
	AttachmentID    string      `json:"attachmentId"`
	Thumbnails      []Thumbnail `json:"thumbnails"`
}

// Reference identifies one version of a managed object, never a filesystem path.
type Reference struct {
	Workspace, TableID, RecordID, FieldID, StoredName, Version string
}

func (r Reference) Encode() string {
	raw, _ := json.Marshal([6]string{r.Workspace, r.TableID, r.RecordID, r.FieldID, r.StoredName, r.Version})
	return base64.RawURLEncoding.EncodeToString(raw)
}

func ParseReference(id, workspace string) (Reference, error) {
	invalid := attachmentError("attachment.reference_invalid", "attachment reference is invalid", false)
	if workspace == "" || id == "" || len(id) > 2048 {
		return Reference{}, invalid
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(id)
	var parts []string
	if err != nil || json.Unmarshal(raw, &parts) != nil || len(parts) != 6 || parts[0] != workspace {
		return Reference{}, invalid
	}
	for _, part := range parts {
		if part == "" || len(part) > 255 || part == "." || part == ".." || strings.ContainsAny(part, "/\\\\:") || strings.IndexFunc(part, unicode.IsControl) >= 0 {
			return Reference{}, invalid
		}
	}
	return Reference{parts[0], parts[1], parts[2], parts[3], parts[4], parts[5]}, nil
}

type Download struct {
	Reader      io.ReadSeekCloser
	Name        string
	ContentType string
	Size        int64
}

type IntegrityIssue struct {
	Code       string `json:"code"`
	TableID    string `json:"tableId"`
	RecordID   string `json:"recordId"`
	FieldID    string `json:"fieldId"`
	StoredName string `json:"storedName"`
}

type IntegrityReport struct {
	CheckedMetadata int              `json:"checkedMetadata"`
	CheckedVersions int              `json:"checkedVersions"`
	MissingFiles    []IntegrityIssue `json:"missingFiles"`
	MissingMetadata []IntegrityIssue `json:"missingMetadata"`
	CorruptFiles    []IntegrityIssue `json:"corruptFiles"`
	OrphanFiles     []IntegrityIssue `json:"orphanFiles"`
	OrphanVersions  []IntegrityIssue `json:"orphanVersions"`
	Valid           bool             `json:"valid"`
}

type RestoreItem struct {
	Source           string `json:"source"`
	VersionID        string `json:"versionId,omitempty"`
	SourceStoredName string `json:"sourceStoredName"`
	OriginalName     string `json:"originalName"`
	MIMEType         string `json:"mimeType"`
	Size             int64  `json:"size"`
	SHA256           string `json:"sha256"`
}

type RestorePlan struct {
	TableID      string        `json:"tableId"`
	RecordID     string        `json:"recordId"`
	FieldID      string        `json:"fieldId"`
	CurrentNames []string      `json:"currentNames"`
	Items        []RestoreItem `json:"items"`
}
