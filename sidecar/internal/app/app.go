// Package app composes the PocketBase process without exposing PocketBase
// details to the desktop launch protocol.
package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"path/filepath"
	"sync"
	"time"

	"github.com/pocketbase/pocketbase"
	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/attachments"
	"github.com/vibetable/vibetable/sidecar/internal/audit"
	"github.com/vibetable/vibetable/sidecar/internal/auditledger"
	"github.com/vibetable/vibetable/sidecar/internal/auth"
	"github.com/vibetable/vibetable/sidecar/internal/buildinfo"
	"github.com/vibetable/vibetable/sidecar/internal/computed"
	"github.com/vibetable/vibetable/sidecar/internal/fieldchange"
	"github.com/vibetable/vibetable/sidecar/internal/fieldresource"
	"github.com/vibetable/vibetable/sidecar/internal/formula"
	"github.com/vibetable/vibetable/sidecar/internal/health"
	"github.com/vibetable/vibetable/sidecar/internal/importhistory"
	"github.com/vibetable/vibetable/sidecar/internal/importvalue"
	"github.com/vibetable/vibetable/sidecar/internal/jobs"
	"github.com/vibetable/vibetable/sidecar/internal/launch"
	"github.com/vibetable/vibetable/sidecar/internal/lookup"
	"github.com/vibetable/vibetable/sidecar/internal/metadata"
	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	"github.com/vibetable/vibetable/sidecar/internal/pluginstore"
	"github.com/vibetable/vibetable/sidecar/internal/productrpc"
	"github.com/vibetable/vibetable/sidecar/internal/query"
	"github.com/vibetable/vibetable/sidecar/internal/queryschema"
	"github.com/vibetable/vibetable/sidecar/internal/realtime"
	"github.com/vibetable/vibetable/sidecar/internal/relation"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaapi"
	"github.com/vibetable/vibetable/sidecar/internal/startup"
	"github.com/vibetable/vibetable/sidecar/internal/workspacev2"
	"github.com/vibetable/vibetable/sidecar/migrations"
)

const (
	healthPath    = "/api/vibetable/v1/health"
	buildInfoPath = "/api/vibetable/v1/build-info"
	shutdownPath  = "/api/vibetable/v1/shutdown"
)

type Options struct {
	DataDir            string
	Dev                bool
	Session            auth.Secret
	Logger             *slog.Logger
	ReadyWriter        io.Writer
	OnBootstrapReady   func() error
	OnWorkspaceV2Ready func(*workspacev2.Runtime) error
	WorkspaceV2        *WorkspaceV2Options
}

type WorkspaceV2Options struct {
	WorkspaceID  string
	SessionEpoch uint64
	FenceEpoch   uint64
	ClaimID      string
	ReplicaRoot  string
}

func New(options Options) (*pocketbase.PocketBase, error) {
	if options.DataDir == "" {
		return nil, errors.New("data directory is required")
	}
	if options.Session.IsZero() {
		return nil, errors.New("session secret is required")
	}
	if options.Logger == nil {
		return nil, errors.New("logger is required")
	}
	if options.ReadyWriter == nil {
		return nil, errors.New("ready writer is required")
	}
	if options.WorkspaceV2 != nil {
		if err := workspacev2.ValidateStartupBinding(
			options.DataDir,
			options.WorkspaceV2.WorkspaceID,
			options.WorkspaceV2.SessionEpoch,
			options.WorkspaceV2.FenceEpoch,
			options.WorkspaceV2.ClaimID,
		); err != nil {
			return nil, err
		}
	}
	if err := formula.ValidateRuntime(); err != nil {
		return nil, err
	}
	var attachmentWorkspace string
	if options.WorkspaceV2 != nil {
		attachmentWorkspace = options.WorkspaceV2.WorkspaceID
	}
	attachmentManager, err := attachments.New(attachments.WithWorkspaceID(attachmentWorkspace))
	if err != nil {
		return nil, err
	}
	querySource, err := queryschema.New(options.DataDir)
	if err != nil {
		return nil, err
	}
	pocketbase.Version = buildinfo.PocketBaseVersion
	pb := pocketbase.NewWithConfig(pocketbase.Config{
		DefaultDataDir:  options.DataDir,
		DefaultDev:      options.Dev,
		HideStartBanner: true,
	})
	migrations.Register(pb)
	formulaCompiler := formula.NewAppCompiler(pb)
	formulaCalculator := formula.NewCalculator(formulaCompiler)
	queryPort := query.NewPort(pb, querySource)
	realtimeHub := realtime.New(pb)
	jobService := jobs.New(
		pb,
		nil,
		jobs.WithTaskPublisher(realtimeHub),
		jobs.WithDataPublisher(realtimeHub),
	)
	mutationOptions := []mutation.Option{
		mutation.WithFormulaCalculator(computed.New(
			lookup.NewCalculator(),
			formulaCalculator,
		)),
		mutation.WithAttachmentManager(attachmentManager),
		mutation.WithPublisher(jobService),
		mutation.WithComputationInvalidator(jobService),
		mutation.WithPublishContext(jobService.PublishContext()),
	}
	if barrier := newE2EMutationBarrierFromEnvironment(); barrier != nil {
		mutationOptions = append(
			mutationOptions,
			mutation.WithFaultInjector(barrier),
		)
	}
	mutationKernel := mutation.New(
		pb,
		mutation.MetadataSchemaSource{},
		mutationOptions...,
	)
	// The import result projection is the durable import history: it is
	// promoted to succeeded only inside the business mutation transaction,
	// so the mutation routes see the projected kernel while background jobs
	// and restore paths keep the raw kernel.
	importHistoryStore := importhistory.NewStore()
	jobService.SetKernel(mutationKernel)
	ledgerRoot := filepath.Join(filepath.Dir(options.DataDir), "audit")
	ledger, err := auditledger.Open(ledgerRoot)
	if err != nil {
		jobService.Shutdown()
		return nil, err
	}
	auditDrainer, err := auditledger.NewDrainer(ledger, 256)
	if err != nil {
		_ = ledger.Close()
		jobService.Shutdown()
		return nil, err
	}
	auditOutbox, err := auditledger.NewPocketBaseOutbox(pb)
	if err != nil {
		_ = ledger.Close()
		jobService.Shutdown()
		return nil, err
	}
	auditOptions := []audit.Option{
		audit.WithAttachmentHistory(attachmentManager),
		audit.WithLogger(options.Logger),
	}
	if options.WorkspaceV2 != nil {
		auditOptions = append(
			auditOptions,
			audit.WithLedgerHistory(ledger),
		)
	}
	auditService, err := audit.New(
		pb,
		mutationKernel,
		auditOptions...,
	)
	if err != nil {
		_ = ledger.Close()
		jobService.Shutdown()
		return nil, err
	}
	relationService := relation.New(pb, queryPort, mutationKernel)
	migrationOptions := []fieldchange.MigrationOption{
		fieldchange.WithMigrationContext(jobService.Context()),
		fieldchange.WithMigrationLogger(options.Logger),
		fieldchange.WithBackfillWriter(func(
			ctx context.Context,
			plan v2.FieldChangePlan,
			jobID string,
			recordID string,
			value any,
		) error {
			_, err := mutationKernel.Apply(ctx, mutation.Request{
				ContractVersion: mutation.ContractVersion,
				RequestID:       "field-backfill-" + jobID + "-" + recordID,
				IdempotencyKey:  "field-backfill-" + jobID + "-" + recordID,
				TableID:         plan.Intent.TableID,
				SchemaRevision:  plan.ExpectedSchemaRev,
				Operations: []mutation.Operation{{
					Kind:     mutation.OperationUpdate,
					RecordID: &recordID,
					Values: map[string]any{
						plan.After.Identity.FieldID: value,
					},
				}},
				Actor: mutation.Actor{
					Type: "system", ID: "field-backfill",
				},
				InternalBypassMigrationFence: true,
			})
			return err
		}),
	}
	if fault := newE2EMigrationFaultFromEnvironment(); fault != nil {
		migrationOptions = append(migrationOptions, fault)
	}
	fieldMigration := fieldchange.NewMigrationService(
		pb, fieldchange.NewPocketBasePlanStore(pb), migrationOptions...,
	)
	startedAt := time.Now().UTC()
	var workspaceRuntime *workspacev2.Runtime
	pb.OnServe().BindFunc(func(event *core.ServeEvent) error {
		// VibeTable owns the local data lifecycle. Never expose PocketBase's
		// first-run superuser installer to the desktop user.
		event.InstallerFunc = nil
		var shutdownOnce sync.Once
		requestShutdown := func() {
			shutdownOnce.Do(func() {
				go func() {
					// Let the accepted RPC response leave the socket before
					// closing the listener and runtime.
					time.Sleep(50 * time.Millisecond)
					ctx, cancel := context.WithTimeout(
						context.Background(),
						10*time.Second,
					)
					defer cancel()
					if err := event.Server.Shutdown(ctx); err != nil {
						options.Logger.Error(
							"sidecar.shutdown_failed",
							"errorCode",
							"sidecar.shutdown_failed",
						)
					}
				}()
			})
		}

		if options.OnBootstrapReady != nil {
			if err := options.OnBootstrapReady(); err != nil {
				return err
			}
		}
		rawListener, err := launch.OpenLoopback()
		if err != nil {
			return err
		}

		event.Server.Addr = rawListener.Addr().String()
		bindVibetableSessionAuth(event.Router, options.Session)
		if options.WorkspaceV2 != nil {
			bindWorkspaceV2WriteBoundary(event)
		}
		businessGate := businessWriteGate(func(
			ctx context.Context,
			kind string,
			identity string,
			apply func(context.Context) error,
		) error {
			if options.WorkspaceV2 == nil {
				return apply(ctx)
			}
			if workspaceRuntime == nil {
				return errors.New("workspace.business_write_unavailable")
			}
			return workspaceRuntime.CoordinateBusinessWrite(
				ctx,
				kind,
				identity,
				apply,
			)
		})
		idempotentBusinessGate := businessWriteGate(func(
			ctx context.Context,
			kind string,
			identity string,
			apply func(context.Context) error,
		) error {
			if options.WorkspaceV2 == nil {
				return apply(ctx)
			}
			if workspaceRuntime == nil {
				return errors.New("workspace.business_write_unavailable")
			}
			return workspaceRuntime.CoordinateIdempotentBusinessWrite(
				ctx,
				kind,
				identity,
				apply,
			)
		})

		event.Router.GET(healthPath, func(request *core.RequestEvent) error {
			snapshot, status := health.Check(
				request.App.DataDir(),
				startedAt,
				buildinfo.Current(migrations.Hash()),
				time.Now().UTC(),
				func() error {
					if _, err := request.App.DB().NewQuery("SELECT 1").Execute(); err != nil {
						return err
					}
					_, err := request.App.FindCollectionByNameOrId("vibetable_tables")
					return err
				},
			)
			return request.JSON(status, snapshot)
		})
		event.Router.GET(buildInfoPath, func(request *core.RequestEvent) error {
			return request.JSON(http.StatusOK, buildinfo.Current(migrations.Hash()))
		})
		if options.WorkspaceV2 == nil {
			registerAdminRoutes(event)
		}
		registerSchemaRoutes(
			event.Router,
			schemaapi.New(pb),
			jobService,
			businessGate,
			idempotentBusinessGate,
		)
		var fieldProtectionVerifier fieldchange.ProtectionSnapshotVerifier
		if options.WorkspaceV2 != nil {
			fieldProtectionVerifier = func(
				ctx context.Context,
				snapshotID string,
			) error {
				if workspaceRuntime == nil {
					return errors.New("workspace.protection_unavailable")
				}
				return workspaceRuntime.VerifyProtectionSnapshot(
					ctx,
					snapshotID,
				)
			}
		}
		fieldSettings := registerFieldRoutes(
			event.Router, pb, fieldMigration, jobService, options.Logger,
			fieldProtectionVerifier, mutationKernel,
			businessGate,
		)
		importWorkspaceID := ""
		var importSessionEpoch uint64
		if options.WorkspaceV2 != nil {
			importWorkspaceID = options.WorkspaceV2.WorkspaceID
			importSessionEpoch = options.WorkspaceV2.SessionEpoch
		}
		importPlans := newImportPlanOwner(importWorkspaceID)
		registerImportRoutes(
			event.Router,
			importvalue.NewWithQuery(fieldchange.NewCatalog(pb), queryPort),
			importPlans,
		)
		registerSourceImportRoutes(event.Router, pb, importPlans, newSourceImportAuthority(fieldSettings, mutationKernel, businessGate), attachmentManager, importSessionEpoch, businessGate)
		registerImportHistoryRoutes(event.Router, pb, importHistoryStore, idempotentBusinessGate)
		registerQueryRoutes(event.Router, queryPort)
		registerFormulaRoutes(event.Router, pb, formulaCompiler)
		registerJobRoutes(event.Router, jobService)
		registerMutationRoutes(event.Router, importhistory.Project(mutationKernel, importHistoryStore), attachmentManager, businessGate)
		registerAttachmentRoutes(event.Router, attachmentManager)
		registerAuditRoutes(event.Router, auditService)
		registerRelationRoutes(event.Router, relationService, businessGate)
		registerRealtimeRoutes(
			event.Router, realtimeHub, schemaapi.New(pb),
		)
		registerMetadataRoutes(
			event.Router,
			metadata.New(pb),
			businessGate,
			idempotentBusinessGate,
		)
		if options.WorkspaceV2 == nil {
			if err := jobService.ResumePending(jobService.Context()); err != nil {
				_ = rawListener.Close()
				return fmt.Errorf("resume durable jobs: %w", err)
			}
		}
		if _, err := auditDrainer.Drain(context.Background(), auditOutbox); err != nil {
			_ = rawListener.Close()
			return fmt.Errorf("drain audit outbox before readiness: %w", err)
		}
		if options.WorkspaceV2 != nil {
			options.Logger.Info("workspace.open.started")
			workspaceRuntime, err = workspacev2.Open(
				context.Background(),
				workspacev2.Options{
					Logger:                 options.Logger,
					App:                    pb,
					DataDir:                options.DataDir,
					WorkspaceID:            options.WorkspaceV2.WorkspaceID,
					SessionEpoch:           options.WorkspaceV2.SessionEpoch,
					FenceEpoch:             options.WorkspaceV2.FenceEpoch,
					ClaimID:                options.WorkspaceV2.ClaimID,
					Ledger:                 ledger,
					Audit:                  auditService,
					RequestShutdown:        requestShutdown,
					ReplicaRoot:            options.WorkspaceV2.ReplicaRoot,
					DeferBackgroundWorkers: true,
					PersistenceFaultInjector: newE2EFileRestoreBarrierFromEnvironment(
						options.DataDir, options.WorkspaceV2.WorkspaceID,
					),
				},
			)
			if err != nil {
				_ = rawListener.Close()
				return fmt.Errorf("open workspace v2 runtime: %w", err)
			}
			options.Logger.Info("workspace.open.completed")
			jobService.SetBusinessWriteGate(
				workspaceRuntime.CoordinateIdempotentBusinessWrite,
			)
			options.Logger.Info("workspace.background_resume.started")
			if err := completeRestoreBeforeResumingJobs(
				workspaceRuntime,
				options.OnWorkspaceV2Ready,
				jobService,
			); err != nil {
				_ = rawListener.Close()
				return err
			}
			options.Logger.Info("workspace.background_resume.completed")
			capabilities := workspaceRuntime.Capabilities()
			plugins := pluginstore.New(pb, capabilities.WorkspaceID, func() {
				if err := realtimeHub.PublishPending(); err != nil {
					options.Logger.Error("plugin.catalog_notification_failed", "errorCode", "realtime.storage_failed")
				}
			})
			options.Logger.Info("workspace.legacy_import.started")
			complete, importErr := plugins.LegacyImportComplete()
			if importErr == nil && !complete {
				importErr = businessGate(context.Background(), "plugin.import", plugins.ImportMarkerKey(), func(ctx context.Context) error {
					_, err := plugins.ImportLegacySQLite(ctx, filepath.Join(options.DataDir, "state", "plugins.db"))
					return err
				})
			}
			if importErr != nil {
				_ = rawListener.Close()
				return fmt.Errorf("import legacy plugin state: %w", importErr)
			}
			options.Logger.Info("workspace.legacy_import.completed")
			registerPluginStoreRoutes(event.Router, plugins, businessGate)
			registerPluginDataRoutes(event.Router, pb, querySource, capabilities.WorkspaceID, capabilities.SessionEpoch)
			registerPluginSurfaceAPIRoutes(event.Router, pb, querySource, mutationKernel, capabilities.WorkspaceID, capabilities.SessionEpoch, businessGate, &pluginSurfaceIO{plans: importPlans, attachments: attachmentManager, models: &fieldSettings, transactionEpoch: workspaceRuntime.BusinessEpoch})
			registerPluginWorkerRetiredRoutes(event.Router)
			schemaCatalog := schemaapi.New(pb)
			contentMetadata := metadata.NewContentService(pb, querySource, workspaceRuntime.ValidateDocumentLink)
			presets := metadata.NewPreset(pb)
			legacyPreservation := metadata.NewLegacyPreservation(pb)
			paste := newPasteOwner(schemaCatalog.Describe, queryPort, importvalue.New(fieldchange.NewCatalog(pb)), mutationKernel, businessGate, capabilities.WorkspaceID)
			productRegistrations := append([]productrpc.Registration{
				pastePreviewRegistration(paste),
				pasteApplyRegistration(paste),
				contentMetadataRegistration("contentProfile.load", contentMetadata, businessGate),
				contentMetadataRegistration("contentProfile.commit", contentMetadata, businessGate),
				contentMetadataRegistration("contentProfile.delete", contentMetadata, businessGate),
				contentMetadataRegistration("recordDocumentLink.list", contentMetadata, businessGate),
				contentMetadataRegistration("recordDocumentLink.listByDocument", contentMetadata),
				contentMetadataRegistration("recordDocumentLink.commit", contentMetadata, businessGate),
				contentMetadataRegistration("recordDocumentLink.repair", contentMetadata, businessGate),
				contentMetadataRegistration("recordDocumentLink.delete", contentMetadata, businessGate),
				contentMetadataRegistration("materialGroup.listByDocument", contentMetadata),
				contentMetadataRegistration("materialGroup.commit", contentMetadata, businessGate),
				contentMetadataRegistration("materialGroup.delete", contentMetadata, businessGate),
				presetRegistration("preset.list", presets, businessGate),
				presetRegistration("preset.save", presets, businessGate),
				presetRegistration("preset.delete", presets, businessGate),
				legacyLayoutSnapshotRegistration(legacyPreservation),
				mutationPreviewRegistration(mutationKernel),
				mutationApplyRegistration(mutationKernel, businessGate),
				fieldSettingsDescribeRegistration(fieldSettings),
				productrpc.ReconcileRegistration(schemaCatalog),
				lookupListRegistration(relationService),
				lookupDraftPreviewRegistration(pb),
				lookupQueryRegistration(relationService),
				lookupValuePageRegistration(relationService),
				relationSearchTargetsRegistration(relationService),
				relationInspectPairRegistration(pb),
				queryReadRowsRegistration(queryPort),
				queryPageRegistration(queryPort),
				queryValidateSnapshotRegistration(queryPort),
				schemaDescribeRegistration(pb, relationService),
				queryCursorOpenRegistration(queryPort),
				queryCursorFetchRegistration(queryPort),
				schemaGetTableRegistration(pb),
				schemaListRegistration(schemaCatalog),
				querySelectionOpenRegistration(queryPort),
				productrpc.AttachmentListRegistration(pb, attachmentManager),

				historyReadRegistration(workspaceRuntime),
				historyPreviewRestoreRegistration(workspaceRuntime),
				historyApplyRestoreRegistration(workspaceRuntime),
				queryViewRegistration(queryPort),
				workCalendarReadRegistration(metadata.New(pb)),
				workCalendarCommitRegistration(metadata.New(pb), businessGate),
				relationPreviewDeltaRegistration(relationService),
			}, retiredLayoutRegistrations()...)
			productRegistrations = append(
				productRegistrations, schemaFieldChangeRegistrations(fieldSettings, schemaCatalog)...,
			)
			productRegistrations = append(
				productRegistrations, formulaProductRegistrations(
					formulaDomain{app: pb, compiler: formulaCompiler},
				)...,
			)
			productRegistrations = append(productRegistrations, relationWriteRegistrations(relationService, queryPort, businessGate)...)
			versions := metadata.NewContentVersions(pb, workspaceRuntime, auditService)
			for _, method := range []string{"version.list", "version.create", "version.save", "version.compare", "version.promote", "version.delete"} {
				productRegistrations = append(productRegistrations, contentVersionRegistration(method, versions, businessGate))
			}
			productRegistrations = append(productRegistrations, PluginSharedStateRegistrations(plugins, businessGate)...)
			productRegistrations = append(
				productRegistrations,
				pluginPreservationSnapshotRegistration(plugins),
			)
			// Field protection (#591): manager view, enable and release. Release stays
			// available while a plugin is disabled or after it was uninstalled.
			productRegistrations = append(productRegistrations, fieldProtectionRegistrations(pb, capabilities.WorkspaceID, businessGate)...)
			productDispatcher, err := productrpc.New(productrpc.Identity{
				WorkspaceID:  capabilities.WorkspaceID,
				SessionEpoch: capabilities.SessionEpoch,
				FenceEpoch:   capabilities.FenceEpoch,
				ClaimID:      capabilities.ClaimID,
			}, productRegistrations...)
			if err != nil {
				_ = rawListener.Close()
				return fmt.Errorf("compose Product RPC dispatcher: %w", err)
			}
			registerProductRoutes(event.Router, productDispatcher)
			registerWorkspaceV2Routes(event.Router, workspaceRuntime)
		}
		options.Logger.Info("workspace.field_migration.started")
		if err := fieldMigration.ResumePending(jobService.Context()); err != nil {
			_ = rawListener.Close()
			return fmt.Errorf("resume field migrations: %w", err)
		}
		options.Logger.Info("workspace.field_migration.completed")
		options.Logger.Info("workspace.attachment_cleanup.started")
		if err := fieldresource.RunPendingAttachmentCleanup(
			jobService.Context(), pb,
		); err != nil {
			_ = rawListener.Close()
			return fmt.Errorf("resume attachment cleanup: %w", err)
		}

		options.Logger.Info("workspace.attachment_cleanup.completed")
		event.Router.POST(shutdownPath, func(request *core.RequestEvent) error {
			if err := request.JSON(http.StatusAccepted, map[string]any{
				"status": "stopping",
			}); err != nil {
				return err
			}
			requestShutdown()
			return nil
		})

		listener, err := launch.AnnounceOnFirstAccept(
			rawListener,
			func(address string) error {
				ready := launch.ReadyRecord(
					address,
					buildinfo.Current(migrations.Hash()),
				)
				if err := launch.WriteReady(options.ReadyWriter, ready); err != nil {
					return err
				}
				options.Logger.Info("sidecar.listener_ready")
				return nil
			},
		)
		if err != nil {
			_ = rawListener.Close()
			return err
		}
		event.Listener = listener

		if err := event.Next(); err != nil {
			_ = rawListener.Close()
			return err
		}
		return nil
	})

	pb.OnTerminate().BindFunc(func(event *core.TerminateEvent) error {
		fieldMigration.Shutdown()
		jobService.Shutdown()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		workspaceCloseErr := workspaceRuntime.Close(ctx)
		workspaceRuntime = nil
		_, drainErr := auditDrainer.Drain(ctx, auditOutbox)
		closeErr := ledger.Close()
		options.Logger.Info("sidecar.graceful_shutdown")
		terminateErr := errors.Join(
			workspaceCloseErr,
			drainErr,
			closeErr,
			event.Next(),
		)
		if terminateErr != nil {
			options.Logger.Error(
				"sidecar.shutdown_failed",
				"errorCode",
				"sidecar.shutdown_failed",
			)
		}
		return terminateErr
	})

	// PocketBase owns the serve command and its graceful shutdown. The custom
	// listener above makes the --http value only a harmless fallback.
	pb.RootCmd.SetArgs([]string{
		"serve",
		"--http=127.0.0.1:0",
		"--origins=http://127.0.0.1",
	})
	if err := pb.Bootstrap(); err != nil {
		options.Logger.Error("sidecar.bootstrap_failed", "errorCode", startup.FailureDiagnosticCode(err))
		return nil, fmt.Errorf("bootstrap PocketBase before startup migrations: %w", err)
	}
	if err := pb.RunAllMigrations(); err != nil {
		options.Logger.Error("sidecar.migrations_failed", "errorCode", startup.FailureDiagnosticCode(err))
		resetErr := pb.ResetBootstrapState()
		return nil, errors.Join(fmt.Errorf("run startup migrations: %w", err), resetErr)
	}

	return pb, nil
}
