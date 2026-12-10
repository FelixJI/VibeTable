package app

import (
	"context"
	"encoding/base64"
	"io"
	"sync"
	"time"

	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/attachments"
	"github.com/vibetable/vibetable/sidecar/internal/fieldprotection"
	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
)

type surfaceStagedAttachment struct {
	owner, table, record, field, fileGrant, run string
	expires                                     time.Time
	output                                      bool
}
type surfaceAttachmentStages struct {
	mu    sync.Mutex
	items map[string]surfaceStagedAttachment
}

func (ports *pluginSurfaceIO) dropAttachments(input pluginSurfaceAPIRequest) (any, error) {
	var request struct {
		Handles []string `json:"handles"`
	}
	if ports == nil || ports.attachments == nil || decodePluginParams(input.Request, &request) != nil || len(request.Handles) > 8 {
		return nil, pluginDataError("plugin_capability_invalid")
	}
	ports.outputs.mu.Lock()
	defer ports.outputs.mu.Unlock()
	ports.stages.mu.Lock()
	defer ports.stages.mu.Unlock()
	for _, handle := range request.Handles {
		if output := ports.outputs.items[handle]; output != nil && output.owner == surfaceIOOwner(input) {
			delete(ports.outputs.items, handle)
		}
		if stage, ok := ports.stages.items[handle]; ok && stage.owner == surfaceIOOwner(input) {
			ports.attachments.Drop(handle)
			delete(ports.stages.items, handle)
		}
	}
	return map[string]any{"dropped": true}, nil
}
func (ports *pluginSurfaceIO) authorizeAttachment(input pluginSurfaceAPIRequest, table, record, field string, handles []string, outputOnly bool) error {
	if ports == nil || ports.attachments == nil {
		return pluginDataError("plugin_write_denied")
	}
	ports.stages.mu.Lock()
	defer ports.stages.mu.Unlock()
	for _, handle := range handles {
		stage, ok := ports.stages.items[handle]
		if !ok || outputOnly && !stage.output || stage.owner != surfaceIOOwner(input) || stage.table != table || stage.record != record || stage.field != field || time.Now().After(stage.expires) {
			return pluginDataError("plugin_write_denied")
		}
	}
	return nil
}

// refuseProtectedSurfaceField applies persistent field protection to a plugin
// surface target before any byte is staged. The writer identity is the one the
// host verified for this surface; the kernel decides whether it is the owner.
func refuseProtectedSurfaceField(ctx context.Context, app core.App, input pluginSurfaceAPIRequest, tableID, fieldID string) error {
	table, err := schemaexecution.Describe(ctx, app, tableID)
	if err != nil {
		return err
	}
	writer := &fieldprotection.Owner{PluginID: input.PluginID, InstallationID: input.InstallationID}
	return mutation.RefuseProtectedField(mutation.WithProtectedFieldWriter(ctx, app, writer), app, table, fieldID)
}

func executeSurfaceAttachment(ctx context.Context, app core.App, workspace string, input pluginSurfaceAPIRequest, ports *pluginSurfaceIO) (any, error) {
	if ports == nil || ports.attachments == nil {
		return nil, pluginDataError("plugin_api_unsupported")
	}
	var request struct {
		Collection   string `json:"collection"`
		RecordID     string `json:"recordId"`
		FieldID      string `json:"fieldId"`
		AttachmentID string `json:"attachmentId,omitempty"`
		Name         string `json:"name,omitempty"`
		Base64       string `json:"base64,omitempty"`
		Handle       string `json:"handle,omitempty"`
		FileGrantID  string `json:"fileGrantId,omitempty"`
		RunID        string `json:"runId,omitempty"`
		Offset       int64  `json:"offset,omitempty"`
	}
	if decodePluginParams(input.Request, &request) != nil || request.Offset < 0 {
		return nil, pluginDataError("plugin_capability_invalid")
	}
	if input.Method == "attachment.read" {
		ref, err := attachments.ParseReference(request.AttachmentID, workspace)
		if err != nil {
			return nil, pluginDataError("plugin_file_denied")
		}
		if request.Collection != "" || request.RecordID != "" || request.FieldID != "" {
			return nil, pluginDataError("plugin_capability_invalid")
		}
		var block *surfaceFileBlock
		err = app.RunInTransaction(func(tx core.App) error {
			if _, err := surfaceInstallation(ctx, tx, workspace, input); err != nil {
				return err
			}
			var openErr error
			block, openErr = openSurfaceFileBlock(ctx, tx, ports.attachments, ref.Encode(), request.Offset, 1<<20, 256<<10)
			return openErr
		})
		if block != nil {
			defer block.reader.Close()
		}
		if err != nil {
			return nil, err
		}
		return block.read(ctx)
	}
	if request.Collection == "" || request.RecordID == "" || request.FieldID == "" {
		return nil, pluginDataError("plugin_capability_invalid")
	}
	var result any
	err := app.RunInTransaction(func(tx core.App) error {
		installed, err := surfaceInstallation(ctx, tx, workspace, input)
		if err != nil {
			return err
		}
		table, err := schemaexecution.Describe(ctx, tx, request.Collection)
		if err != nil {
			return pluginDataError("plugin_read_denied")
		}
		field, ok := table.Field(request.FieldID)
		if !ok || field.File == nil {
			return pluginDataError("plugin_read_denied")
		}
		if input.Method == "attachment.stage" {
			if err := refuseProtectedSurfaceField(ctx, tx, input, request.Collection, field.Identity.FieldID); err != nil {
				return err
			}
			policy, err := installed.archivePolicy(ctx, tx, input, request.Collection, field.Identity.FieldID)
			if err != nil {
				return err
			}
			if policy != nil || request.Handle == "" || request.FileGrantID == "" || request.RunID == "" {
				return pluginDataError("plugin_write_denied")
			}
			data, err := base64.StdEncoding.DecodeString(request.Base64)
			if err != nil || len(data) > 1<<20 || len(data) == 0 {
				return pluginDataError("plugin_file_limit")
			}
			ports.stages.mu.Lock()
			defer ports.stages.mu.Unlock()
			if ports.stages.items == nil {
				ports.stages.items = map[string]surfaceStagedAttachment{}
			}
			for handle, stage := range ports.stages.items {
				if time.Now().After(stage.expires) {
					ports.attachments.Drop(handle)
					delete(ports.stages.items, handle)
				}
			}
			if len(ports.stages.items) >= 128 {
				return pluginDataError("plugin_file_limit")
			}
			if _, exists := ports.stages.items[request.Handle]; exists {
				return pluginDataError("plugin_capability_invalid")
			}
			if err := ports.attachments.StageOwned(request.Handle, request.Name, data); err != nil {
				return err
			}
			ports.stages.items[request.Handle] = surfaceStagedAttachment{surfaceIOOwner(input), request.Collection, request.RecordID, field.Identity.FieldID, request.FileGrantID, request.RunID, time.Now().Add(5 * time.Minute), false}
			result = map[string]any{"handle": request.Handle}
			return nil
		}
		refs, err := ports.attachments.RefsByID(ctx, tx, request.Collection, request.RecordID, field.Identity.FieldID)
		if err != nil {
			return err
		}
		if input.Method == "attachment.list" {
			items := []any{}
			for _, ref := range refs {
				items = append(items, map[string]any{"attachmentId": ref.AttachmentID, "displayName": ref.OriginalName, "mediaType": ref.MIMEType, "sizeBytes": ref.Size})
			}
			result = map[string]any{"items": items}
			return nil
		}
		return pluginDataError("plugin_api_unsupported")
	})
	return result, err
}

type surfaceFileBlock struct {
	reader io.ReadCloser
	data   []byte
	pinned int
	eof    bool
}

// PocketBase reopens its blob reader lazily on the first read after a seek.
// Pin that range while the caller's transaction still protects the version.
func openSurfaceFileBlock(ctx context.Context, tx core.App, manager *attachments.Manager, id string, offset, limit, blockSize int64) (*surfaceFileBlock, error) {
	download, err := manager.Open(ctx, tx, id, "")
	if err != nil {
		return nil, err
	}
	if download.Size <= 0 || download.Size > limit || offset < 0 || offset > download.Size {
		_ = download.Reader.Close()
		return nil, pluginDataError("plugin_file_limit")
	}
	length := min(blockSize, download.Size-offset)
	block := &surfaceFileBlock{reader: download.Reader, data: make([]byte, length), eof: offset+length == download.Size}
	if offset > 0 && length > 0 {
		if _, err = download.Reader.Seek(offset, io.SeekStart); err == nil {
			block.pinned, err = io.ReadFull(download.Reader, block.data[:1])
		}
		if err != nil {
			_ = download.Reader.Close()
			return nil, err
		}
	}
	return block, nil
}

func (block *surfaceFileBlock) read(ctx context.Context) (any, error) {
	if _, err := io.ReadFull(block.reader, block.data[block.pinned:]); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return map[string]any{"base64": base64.StdEncoding.EncodeToString(block.data), "eof": block.eof}, nil
}

// Keep the canonical attachment kernel's row guard and field authorization in the business transaction.
func surfaceAttachmentOperation(input pluginSurfaceAPIRequest, ports *pluginSurfaceIO, table string, operation mutation.Operation, outputOnly bool) error {
	if operation.RecordID == nil {
		return pluginDataError("plugin_guard_required")
	}
	if outputOnly && (len(operation.UploadHandles) != 1 || len(operation.RemoveStoredNames) != 0) {
		return pluginDataError("plugin_write_denied")
	}
	return ports.authorizeAttachment(input, table, *operation.RecordID, operation.FieldID, operation.UploadHandles, outputOnly)
}
