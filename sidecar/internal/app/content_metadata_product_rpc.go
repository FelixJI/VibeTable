package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"

	"github.com/vibetable/vibetable/sidecar/internal/contracts/productcapabilities"
	"github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
	"github.com/vibetable/vibetable/sidecar/internal/metadata"
	"github.com/vibetable/vibetable/sidecar/internal/productrpc"
	"github.com/vibetable/vibetable/sidecar/internal/realtime"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

func recordDocumentLinkRegistrations(
	service *metadata.ContentService, gate businessWriteGate, publishPending func() error, logger *slog.Logger,
) []productrpc.Registration {
	write := func(ctx context.Context, kind, identity string, apply func(context.Context) error) error {
		if err := gate(ctx, kind, identity, apply); err != nil {
			return err
		}
		// The receipt is committed. Replays can drain missed outbox events
		// without creating a second change or turning a write into a failure.
		if err := publishPending(); err != nil {
			code := "realtime.storage_failed"
			var failure *realtime.Error
			if errors.As(err, &failure) {
				code = failure.Code
			}
			logger.Error("record_document_link.notification_failed", "errorCode", code)
		}
		return nil
	}
	return []productrpc.Registration{
		contentMetadataRegistration("recordDocumentLink.list", service, gate),
		contentMetadataRegistration("recordDocumentLink.listByDocument", service),
		contentMetadataRegistration("recordDocumentLink.previewMatches", service),
		contentMetadataRegistration("recordDocumentLink.applyMatches", service, write),
		contentMetadataRegistration("recordDocumentLink.commit", service, write),
		contentMetadataRegistration("recordDocumentLink.repair", service, write),
		contentMetadataRegistration("recordDocumentLink.delete", service, write),
	}
}

func contentMetadataRegistration(method string, service *metadata.ContentService, gates ...businessWriteGate) productrpc.Registration {
	return productrpc.Registration{Method: method, Scope: productcapabilities.WorkspaceScope,
		ValidateParams: func(raw json.RawMessage) error { _, err := metadata.DecodeContentParams(method, raw); return err },
		Handler: func(ctx context.Context, raw json.RawMessage) (any, error) {
			params, err := metadata.DecodeContentParams(method, raw)
			if err != nil {
				return nil, err
			}
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			key := ""
			switch value := params.(type) {
			case metadata.ApplyDocumentMatchesRequest:
				key = value.IdempotencyKey
			case workbench.ContentProfileCommitRequest:
				key = value.IdempotencyKey
			case workbench.ContentProfileDeleteRequest:
				key = value.IdempotencyKey
			case workbench.RecordDocumentLinkCommitRequest:
				key = value.IdempotencyKey
			case workbench.RecordDocumentLinkRepairRequest:
				key = value.IdempotencyKey
			case workbench.RecordDocumentLinkDeleteRequest:
				key = value.IdempotencyKey
			case workbench.MaterialGroupCommitRequest:
				key = value.IdempotencyKey
			case workbench.MaterialGroupDeleteRequest:
				key = value.IdempotencyKey
			}
			var result any
			apply := func(call context.Context) error {
				var err error
				switch value := params.(type) {
				case metadata.DocumentMatchRequest:
					result, err = service.PreviewDocumentMatches(call, value)
				case metadata.ApplyDocumentMatchesRequest:
					result, err = service.ApplyDocumentMatches(call, value)
				case workbench.ContentProfileLoadRequest:
					result, err = service.LoadProfile(call, value.TableId)
				case workbench.ContentProfileCommitRequest:
					result, err = service.CommitProfile(call, value)
				case workbench.ContentProfileDeleteRequest:
					result, err = service.DeleteProfile(call, value)
				case workbench.RecordDocumentLinkListRequest:
					result, err = service.ListLinks(call, value.TableId, value.RecordId)
				case workbench.RecordDocumentLinkByDocumentRequest:
					result, err = service.ListLinksByDocument(call, value)
				case workbench.RecordDocumentLinkCommitRequest:
					result, err = service.CommitLink(call, value)
				case workbench.RecordDocumentLinkRepairRequest:
					result, err = service.RepairLink(call, value)
				case workbench.RecordDocumentLinkDeleteRequest:
					result, err = service.DeleteLink(call, value)
				case workbench.MaterialGroupByDocumentRequest:
					result, err = service.ListMaterialGroupsByDocument(call, value)
				case workbench.MaterialGroupCommitRequest:
					result, err = service.CommitMaterialGroup(call, value)
				case workbench.MaterialGroupDeleteRequest:
					result, err = service.DeleteMaterialGroup(call, value)
				}
				return err
			}
			if key == "" {
				err = apply(ctx)
			} else {
				err = runBusinessWrite(ctx, gates, metadata.ContentWriteKind(method), key, apply)
			}
			if err != nil {
				if errors.Is(err, writecoordinator.ErrExternalCommitted) {
					return nil, writecoordinator.ErrExternalCommitted
				}
				var domain *metadata.ContentError
				if errors.As(err, &domain) {
					return nil, &productrpc.ContentModelError{Code: domain.Code, Message: domain.Message, Path: domain.Path}
				}
				return nil, err
			}
			return result, nil
		},
	}
}
