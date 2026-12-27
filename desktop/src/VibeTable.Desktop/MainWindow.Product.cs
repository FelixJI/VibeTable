using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using VibeTable.Contracts;
using VibeTable.Desktop.Services;
using VibeTable.Desktop.ViewModels;
using VibeTable.DocumentDiff.OpenXml;
using VibeTable.Infrastructure.Backend;
using VibeTable.Infrastructure.PocketBase;
using VibeTable.Infrastructure.Rpc;
using VibeTable.Infrastructure.Workspace;

namespace VibeTable.Desktop;

/// <summary>
/// PocketBase-only desktop composition root. Provider lifecycle, credentials,
/// and filesystem capabilities remain in native services; the renderer sees
/// only the closed product contracts.
/// </summary>
public partial class MainWindow : Window
{
    internal static readonly TimeSpan WorkspaceSessionShutdownTimeout =
        BackendLaunchOptions.DefaultStopTimeout
        + PocketBaseLaunchOptions.DefaultStopTimeout
        + TimeSpan.FromSeconds(2);

    private readonly ProductionWorkspaceRuntimeFactory _runtime;
    private readonly WebMessageRouter _router;
    private readonly ProductWebViewBridge _webBridge;
    private readonly ShellBootstrap _shellBootstrap;
    private readonly WorkspaceRegistry _workspaceRegistry;
    private readonly WorkspaceSessionManager _workspaceSessions;
    private readonly WorkspaceSessionEnvelopeFilter _workspaceSessionFilter;
    private readonly WorkspaceProviderPolicy _providerPolicy;
    private readonly WorkspaceRepositoryOnboardingService _repositoryOnboarding;
    private readonly WorkspaceReplicaRecoveryService _replicaRecovery;
    private readonly IWorkspaceRepositoryRecoveryUi _repositoryRecoveryUi;
    private readonly WorkspacePathGrantStore _workspacePathGrants;
    private readonly WorkspaceProductController _workspaceProduct;
    private readonly IDatabasePicker _databasePicker;
    private readonly ProductTableComposition _tableComposition;
    private readonly ProductRealtimeSession _productRealtime;
    private HostProductRpcBinding? _configuredProductBinding;
    private JsonRpcClient? _pluginClient;
    private readonly PluginProjectContextBindingRegistry _databaseOpens;
    private readonly ProductAuthorityTransitionCoordinator _authorityTransition;
    private readonly DocumentRequestController _documentRequests;
    private readonly NativeProductFileRequestController _nativeProductFiles;
    private readonly LegacyLayoutRequestController _legacyLayouts;
    private readonly PluginPreservationRequestController _pluginPreservation;
    private readonly PluginSurfaceSessionManager _pluginSurfaces;
    private readonly PluginWebViewResourceHost _pluginResources;
    private readonly PluginRequestDispatcher _pluginDispatcher;
    private readonly ApplicationRequestController _applicationRequests;
    private readonly HostRequestDispatcher _hostRequests;
    private readonly ILocalDocumentActions _documentActions;
    private readonly ILocalDocumentPreview _attachmentPreview;
    private readonly string _attachmentPreviewRoot;
    private readonly string _productDataRoot;

    /// <summary>Session-frozen data root; a runtime portable-mode switch only
    /// takes effect after the next launch migrates the data.</summary>
    private readonly string _dataRoot;
    private readonly string _activityRootBase;
    private readonly MainWindowViewModel _viewModel;
    private readonly TestModeReadinessWriter? _readiness;
    private readonly IUpdateActivationSettlement? _updateActivation;
    private readonly UpdateActivationWorkspaceHealthGate? _updateWorkspaceHealth;
    private readonly string? _e2eControlsDir;
    private readonly AppPreferencesService _appPreferencesService;
    private readonly HostAppearanceService _appearance;
    private readonly TestModeHostController? _testModeHost;
    private readonly CancellationTokenSource _session = new();

    private JsonRpcProductDataGateway? _productGateway;
    private JsonRpcPluginGateway? _pluginGateway;
    private WorkspaceDocumentOsAdapter? _documentWorkspace;
    private ShellBootstrapResult? _shellBootstrapResult;
    private TrayIconController? _trayIcon;
    private RendererRecoveryMenu? _rendererRecoveryMenu;
    private NativeSystemMenuEntry? _githubAuthorizationMenu;
    private GitHubPrivateReleaseAuthorizationWindow? _githubAuthorization;
    // Session-only GitHub private release grants; handed to the package source
    // and dropped on close so no token outlives the window.
    private readonly GitHubPrivateReleaseAuthorizations _githubPrivateReleases = new();
    private bool _explicitExitRequested;
    private bool _nativeCloseDrainPending;
    private bool _nativeCloseDrainCompleted;
    private int _closing;
    private int _rendererBootstrapCompleted;
    private int _updateHealthProbeInProgress;
    private int _updateHealthProbeStarted;
    private bool _startHidden;

    /// <summary>
    /// True when this instance was launched via <c>--autostart</c> by a user
    /// who has enabled tray behavior, so <see cref="App"/> should hide the
    /// window into the tray right after showing it. The composition root
    /// derives this once from <see cref="HostStartupOptions"/> and the
    /// startup preferences; it never changes for a given instance.
    /// </summary>
    internal bool StartHidden => _startHidden;

    internal static IWorkspacePathPicker CreateWorkspacePathPicker(
        HostStartupOptions startup) =>
        startup.TestMode && !string.IsNullOrWhiteSpace(startup.E2eControlsDir)
            ? new TestModeWorkspacePathPicker(startup.E2eControlsDir)
            : new WindowsWorkspacePathPicker();

    public MainWindow()
        : this(null)
    {
    }

    internal MainWindow(IUpdateActivationSettlement? updateActivation)
    {
        _updateActivation = updateActivation;
        HostStartupOptions startup = HostStartupOptions.Current();
        if (startup.TestMode)
            TestModeReadinessWriter.Trace(startup.ReadinessDir, "MainWindow: initializing XAML");
        InitializeComponent();
        if (startup.TestMode)
            TestModeReadinessWriter.Trace(startup.ReadinessDir, "MainWindow: XAML initialized");
        _e2eControlsDir = startup.TestMode
            && !string.IsNullOrWhiteSpace(startup.E2eControlsDir)
                ? Path.GetFullPath(startup.E2eControlsDir)
                : null;
        var shell = new WindowsLocalDocumentActions();
        _documentActions = startup.TestMode
            ? new TestModeLocalDocumentActions(_e2eControlsDir, () => _documentNativeSource, shell)
            : shell;
        _readiness = startup.TestMode
            ? new TestModeReadinessWriter(startup.ReadinessDir)
            : null;
        bool developmentDataRootRequested =
            !string.IsNullOrWhiteSpace(startup.DevelopmentDataRoot);
        if (startup.TestMode && developmentDataRootRequested)
        {
            throw new InvalidOperationException(
                "--dev-data-root cannot be combined with --test-mode.");
        }
        // One data root drives every runtime path: the marker-selected
        // portable/standard root, or the explicit test/dev override. App has
        // already run any pending mode-switch migration and (for portable
        // mode) the writability probe before this composition root opens
        // files.
        string dataRoot = ProductDataRoot.Resolve(startup);
        _dataRoot = dataRoot;
        _productDataRoot = Path.Combine(dataRoot, "shell");
        WindowsStartupRegistration? windowsStartupRegistration = null;
        // Redirected launches never touch the real portable marker; a flipped
        // switch would otherwise schedule a migration that those modes skip.
        IPortableModeStore portableModeStore =
            startup.TestMode || developmentDataRootRequested
                ? new InMemoryPortableModeStore()
                : new MarkerPortableModeStore(
                    AppContext.BaseDirectory,
                    Environment.GetFolderPath(
                        Environment.SpecialFolder.LocalApplicationData));
        _appPreferencesService = new AppPreferencesService(
            new JsonAppPreferencesStore(
                Path.Combine(_productDataRoot, "app-preferences.json")),
            startup.TestMode
                ? (IStartupRegistration)new InMemoryStartupRegistration()
                : (windowsStartupRegistration = WindowsStartupRegistration.ForCurrentProcess()),
            portableModeStore);
        AppPreferences startupPreferences = _appPreferencesService.ReadForStartup();
        // Single Host appearance authority: the persisted AppPreferences theme
        // plus the observed Windows appearance drive the Vt* resource
        // dictionaries (standard WPF dynamic resources) and the projection
        // pushed to the renderer. System-change reconciliation always runs on
        // this window's dispatcher.
        _appearance = new HostAppearanceService(
            new WindowsSystemAppearanceSource(),
            startupPreferences.Theme,
            Dispatcher);
        if (startup.TestModeTrayLifecycle)
        {
            // Persist inside the isolated test-mode data root so the renderer's
            // normal appPreferences.get refresh cannot undo the tray policy
            // before the black-box close request arrives.
            startupPreferences = _appPreferencesService.Update(
                new AppSettingsPreferencesPatch(true, null));
        }
        // Only an auto-started launch reconciles the startup value: a stale
        // pointer left after moving/reinstalling is cleaned so the next boot
        // re-points at the current process (or drops the value entirely).
        // ReconcileForCurrentProcess swallows registry failures itself.
        if (startup.AutoStart && windowsStartupRegistration is not null)
        {
            windowsStartupRegistration.ReconcileForCurrentProcess();
        }
        var releaseUpdateCoordinator = new ReleaseUpdateCoordinator(
            AppContext.BaseDirectory,
            ApplicationVersion.FromAssembly(typeof(MainWindow).Assembly),
            installationEnabled: !developmentDataRootRequested && !startup.TestMode);
        _activityRootBase = Path.Combine(dataRoot, "activity");
        _attachmentPreviewRoot = Path.Combine(
            _productDataRoot,
            "attachment-preview",
            $"p{Environment.ProcessId}-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_attachmentPreviewRoot);
        _attachmentPreview = new ShellDocumentPreview();

        _pluginSurfaces = new PluginSurfaceSessionManager();
        _pluginResources = new PluginWebViewResourceHost(
            new PluginResourceHost(),
            _pluginSurfaces);
        _router = new WebMessageRouter(OnRoutedWebRequest);
        _webBridge = new ProductWebViewBridge(
            this,
            AppWebView,
            _router,
            _pluginResources,
            _readiness,
            OnRendererProcessFailed,
            Path.Combine(dataRoot, "webview2-user-data"),
            stableIsolatedUserDataRoot: true);
        _workspaceRegistry = new WorkspaceRegistry(dataRoot);
        IReadOnlyList<WorkspaceRegistryEntryV2> knownWorkspaces;
        try
        {
            knownWorkspaces = _workspaceRegistry.List();
        }
        catch (WorkspaceRegistryException)
        {
            knownWorkspaces = [];
        }
        Func<PocketBaseLaunchOptions> sidecarOptionsFactory =
            () => PocketBaseHostOptions.Resolve(
                AppContext.BaseDirectory,
                dataRoot);
        Func<BackendLaunchOptions> backendOptionsFactory = () =>
        {
            var backendTemplate = BackendLaunchOptions.ResolveForHost();
            backendTemplate.LogPath = Path.Combine(
                dataRoot, "logs", "backend.log");
            return backendTemplate;
        };
        _runtime = new ProductionWorkspaceRuntimeFactory(
            sidecarOptionsFactory,
            backendOptionsFactory,
            ProductionWorkspaceRuntimeDependencies.Create,
            knownWorkspaces: knownWorkspaces,
            beforePythonStart: _e2eControlsDir is null ? null : () =>
            {
                string request = Path.Combine(_e2eControlsDir, "python-start-fail-once.request");
                if (!File.Exists(request)) return;
                File.Delete(request);
                throw new IOException("TestMode: Python startup failed before supervisor spawn.");
            });
        _repositoryOnboarding = new WorkspaceRepositoryOnboardingService(
            sidecarOptionsFactory,
            _runtime.PrepareRepositoryOnboarding);
        _replicaRecovery = new WorkspaceReplicaRecoveryService(
            sidecarOptionsFactory,
            _runtime);
        _repositoryRecoveryUi = new WorkspaceRepositoryRecoveryUi();
        _providerPolicy = WorkspaceProviderPolicy.Load(AppContext.BaseDirectory);
        _workspacePathGrants = new WorkspacePathGrantStore(
            CreateWorkspacePathPicker(startup));
        _shellBootstrap = new ShellBootstrap(_workspaceRegistry, _webBridge);
        WorkspaceSessionEnvelopeFilter? productionEnvelopeFilter = null;
        _workspaceSessions = new WorkspaceSessionManager(
            _workspaceRegistry,
            _runtime,
            new SidecarWorkspaceProtectionHook(
                _runtime,
                (workspaceId, sessionEpoch) =>
                    productionEnvelopeFilter?.ReserveHostSequence(
                        workspaceId,
                        sessionEpoch)
                    ?? throw new InvalidOperationException(
                        "Workspace request envelope filter is not bound.")),
            new WorkspaceCoordinationLeaseHook(),
            new WorkspaceReplicaPreOpenHook(
                _replicaRecovery,
                _repositoryOnboarding,
                _repositoryRecoveryUi),
            activationTrace: message => _readiness?.Trace(message));
        _workspaceSessionFilter = new WorkspaceSessionEnvelopeFilter(
            _workspaceSessions);
        productionEnvelopeFilter = _workspaceSessionFilter;
        _workspaceSessions.SetRequestDrainHook(_workspaceSessionFilter);
        var snapshotPackages = new SnapshotPackageBroker(
            sidecarOptionsFactory,
            backendOptionsFactory,
            _providerPolicy,
            _workspaceRegistry,
            _workspaceSessions,
            _productDataRoot);
        var workspaceStorage = new WorkspaceStorageBroker(
            _workspaceRegistry,
            _workspaceSessions,
            _providerPolicy,
            _productDataRoot,
            replicas: _replicaRecovery);
        var workspaceReply = new WorkspaceProductReplySink(_webBridge);
        var workspaceHost = new WorkspaceProductHost(
                () => _router.IsReady,
                () => Volatile.Read(ref _closing) != 0,
                () => _documentWorkspace is not null,
                action => { _ = Dispatcher.BeginInvoke(action); },
                OpenProductWorkspaceWhenReady,
                message => _readiness?.WriteError(message));
        var workspaceSession = new WorkspaceProductSessionPort(
            _runtime,
            _workspaceSessions,
            _workspaceSessionFilter);
        _updateWorkspaceHealth = updateActivation is null
            ? null
            : new UpdateActivationWorkspaceHealthGate(
                _workspaceRegistry,
                workspaceSession,
                new CurrentRuntimeUpdateWorkspaceSchemaReader(_runtime, _workspaceSessionFilter),
                reportReady: receipt => _readiness?.WriteUpdateReady(receipt),
                reportFailure: exception => _readiness?.WriteError(
                    "Post-update workspace health probe failed: "
                    + $"{exception.GetType().Name}: {exception.Message}"));
        var storageMeter = new WorkspaceStorageMeter();
        var bootstrap = new WorkspaceBootstrapPublisher(
            workspaceReply,
            workspaceHost,
            workspaceSession,
            _workspaceRegistry,
            _providerPolicy,
            storageMeter);
        var registryTopology = new WorkspaceRegistryTopologyController(
            workspaceSession,
            _workspaceRegistry,
            _providerPolicy,
            new WorkspaceRepositoryOnboardingPort(_repositoryOnboarding),
            _repositoryRecoveryUi,
            _replicaRecovery,
            _workspacePathGrants,
            _productDataRoot,
            _activityRootBase);
        var replicaStatus = new WorkspaceReplicaStatusController(
            workspaceReply,
            workspaceHost,
            workspaceSession,
            _workspaceRegistry,
            new WorkspaceReplicaStatusQuery(workspaceSession),
            bootstrap);
        _workspaceProduct = new WorkspaceProductController(
            workspaceReply,
            workspaceHost,
            workspaceSession,
            registryTopology,
            replicaStatus,
            bootstrap,
            _workspacePathGrants,
            snapshotPackages,
            workspaceStorage,
            () => _session.Token);
        _databasePicker = new SessionProductSourcePicker(_workspaceSessions);

        IPluginPackageSourcePicker pluginPackagePicker =
            _e2eControlsDir is null
                ? new WindowsPluginPackageSourcePicker()
                : new TestModePluginPackageSourcePicker(_e2eControlsDir);
        var productAuthority = new ProductAuthorityEpoch();
        _databaseOpens = new PluginProjectContextBindingRegistry(productAuthority);
        _pluginDispatcher = new PluginRequestDispatcher(
            _webBridge,
            _pluginSurfaces,
            pluginPackagePicker,
            _pluginResources,
            new GitHubPluginPackageSource(
                Path.Combine(_productDataRoot, "plugin-downloads"),
                () => _appPreferencesService.Read(),
                _githubPrivateReleases),
            message => _readiness?.Trace(message),
            () => PluginProjectContext.FromSession(_workspaceSessions.Current),
            productAuthority,
            sharedRpc: async (method, parameters, token) =>
            {
                HostProductRpcBinding binding = _runtime.CaptureHostProductRpcBinding()
                    ?? throw new BackendUnavailableException("Plugin catalog is unavailable.");
                using JsonRpcProductDataGateway gateway = binding.CreateGateway(_workspaceSessionFilter);
                return await gateway.InvokePluginCatalogAsync(method, parameters, token).ConfigureAwait(false);
            },
            ensureGateway: EnsurePluginGatewayAsync,
            sharedReadEmitGate: context => PluginRequestDispatcher.CaptureSharedReadEmitGate(
                _workspaceSessions,
                _workspaceSessionFilter,
                context),
            fieldProtectionRpc: async (scope, method, parameters, token) =>
            {
                if (!_workspaceSessionFilter.TryCapture(scope, out var lease) || lease is null)
                    throw new PluginRequestDispatcher.PluginDispatchException(
                        "BAD_WORKSPACE_SCOPE", "Field protection belongs to a retired workspace session.");
                using (lease)
                using (var call = CancellationTokenSource.CreateLinkedTokenSource(token, lease.CancellationToken))
                {
                    WorkspaceSessionV2 session = _workspaceSessions.Current;
                    if (session.WorkspaceId != scope.WorkspaceId || session.SessionEpoch != scope.SessionEpoch)
                        throw new PluginRequestDispatcher.PluginDispatchException(
                            "BAD_WORKSPACE_SCOPE", "Field protection belongs to a retired workspace session.");
                    if (method is "plugin.fieldProtection.enable" or "plugin.fieldProtection.release"
                        && session.OpenMode == WorkspaceOpenMode.ReadOnly)
                        throw new PluginRequestDispatcher.PluginDispatchException(
                            "WORKSPACE_READ_ONLY", "The workspace is open read-only.");
                    HostProductRpcBinding binding = _runtime.CaptureHostProductRpcBinding(session)
                        ?? throw new BackendUnavailableException("Field protection is unavailable.");
                    using JsonRpcProductDataGateway gateway = binding.CreateGateway(_workspaceSessionFilter);
                    return await gateway.InvokePluginCatalogAsync(method, parameters, call.Token).ConfigureAwait(false);
                }
            },
            packageCacheRoot: projectKey =>
            {
                WorkspaceRegistryEntryV2? workspace = _runtime.CurrentWorkspace;
                return workspace is not null && projectKey == $"local:{workspace.WorkspaceId:N}"
                    ? Path.Combine(WorkspaceLayout.Paths(ProductionWorkspaceRuntimeFactory.RuntimeRoot(workspace)).Data,
                        "state", "plugin-packages") : null;
            });
        _webBridge.PluginInteractionRequested += OnPluginInteractionRequested;
        try
        {
            _tableComposition = new ProductTableComposition(
                _runtime,
                _workspaceSessions,
                _workspaceSessionFilter,
                _webBridge,
                _databasePicker,
                productAuthority,
                _databaseOpens,
                () => _router.IsReady,
                () => Volatile.Read(ref _closing) != 0,
                HasCurrentProductGateways,
                message => _readiness?.Trace(message),
                typeof(MainWindow).Assembly.GetName().Version?.ToString() ?? "unknown",
                BindProductGatewaysAsync);
            _productRealtime = new ProductRealtimeSession(_runtime,
                () => Volatile.Read(ref _updateHealthProbeInProgress) == 0
                    ? _runtime.CaptureProductSidecarGeneration() : null,
                _workspaceSessions, _workspaceSessionFilter, _webBridge.Realtime,
                _tableComposition.Workspace.UpdateKnownCatalog, code => _readiness?.Trace(code),
                projectPluginCatalog: _pluginDispatcher.ProjectCatalogEvent,
                observePluginData: (snapshot, topic, payload, gate) => _webBridge.PluginApi?.OfferInvalidation(snapshot, topic, payload, gate),
                beginCatalogTurn: _tableComposition.Workspace.BeginCatalogTurn);
            _authorityTransition = new ProductAuthorityTransitionCoordinator(
                productAuthority,
                _tableComposition.Dispatcher.RetireDatabaseOpensAfterAuthorityTransition,
                _pluginDispatcher.SetProjectContextAfterAuthorityTransition,
                _tableComposition.Dispatcher.PostRetiredDatabaseOpenCancellations);
            _documentRequests = new DocumentRequestController(
                _webBridge,
                () => _documentWorkspace,
                () => _webBridge.CurrentNativeFilePaths?.ToArray() ?? [],
                BeginDocumentDragOut,
                (action, token) => Dispatcher.InvokeAsync(
                    action, System.Windows.Threading.DispatcherPriority.Normal, token).Task,
                () => _session.Token);
            _nativeProductFiles = new NativeProductFileRequestController(
                _webBridge,
                new ProductFileRpcGatewayAdapter(() => _productGateway),
                new WindowsNativeProductFileHost(
                    this,
                    () => _webBridge.CurrentNativeFilePaths?.ToArray() ?? [],
                    _e2eControlsDir,
                    _attachmentPreviewRoot,
                    _attachmentPreview),
                () => _session.Token,
                message => _readiness?.Trace(message));
            _legacyLayouts = new LegacyLayoutRequestController(_webBridge, _workspaceSessionFilter,
                () => _productGateway, ResolveLegacyLayoutBroker,
                () => Dispatcher.Invoke(() => LegacyLayoutSaveDialog.Select(this, _e2eControlsDir)));
            _pluginPreservation = new PluginPreservationRequestController(_webBridge, _workspaceSessionFilter,
                () => _productGateway, ResolveLegacyLayoutBroker,
                () => PluginProjectContext.FromSession(_workspaceSessions.Current), ResolvePluginPackageCacheRoot,
                () => Dispatcher.Invoke(() => PluginPreservationSaveDialog.Select(this, _e2eControlsDir)));
            _webBridge.PluginApi = new PluginSurfaceApi(_pluginSurfaces, _pluginDispatcher.Tasks,
                () => _runtime.CaptureProductSidecarGeneration(), _webBridge,
                subscriptionSource: (snapshot, action) => _productRealtime?.TryUseSubscriptionSource(snapshot, action) == true,
                preparePrint: _webBridge.PreparePluginPrintAsync,
                showPrint: () => (AppWebView.CoreWebView2
                    ?? throw new InvalidOperationException("The product renderer is unavailable.")).ShowPrintUI(),
                releasePrint: _webBridge.ReleasePluginPrintAsync,
                files: () => _productGateway?.EnableHostFiles() ?? throw new BackendUnavailableException("Plugin files are unavailable."),
                fileHost: new WindowsNativeProductFileHost(this, () => [], _e2eControlsDir, _attachmentPreviewRoot, _attachmentPreview),
                pickFile: pick => Dispatcher.InvokeAsync(pick).Task,
                dataIo: () => _productGateway?.CapturePluginDataIo() ?? throw new BackendUnavailableException("Plugin DataIO is unavailable."),
                documents: () => _documentWorkspace,
                refreshModelCatalog: (snapshot, token) => _productRealtime?.RefreshCatalogAsync(snapshot, token, "plugin_model") ?? Task.CompletedTask,
                serviceVault: new PluginServiceVault(_productDataRoot, PluginServiceVaultApproval.ConfirmAsync));
            var preferences = new AppPreferencesUseCases(
                _appPreferencesService,
                new AppPreferencesEffects(
                    _appearance,
                    ApplyAppPreferences,
                    () => _ = EnsureTrayIcon()),
                startupPreferences);
            var preferenceRequests = new AppPreferencesRequestAdapter(
                _webBridge, preferences, message => _readiness?.Trace(message));
            _applicationRequests = new ApplicationRequestController(
                _webBridge,
                new ApplicationRequestHost(RequestExit, message => _readiness?.Trace(message)),
                preferences,
                releaseUpdateCoordinator,
                new DailyQuoteHostClient(),
                () => _session.Token);
            _hostRequests = new HostRequestDispatcher(
                _webBridge,
                new HostLifecycleRequestController(
                    _webBridge,
                    new HostLifecycleActions(
                        OnRendererReady,
                        RequestExit,
                        RetryStartup,
                        OpenPocketBaseAdmin,
                        HandleDiagnosticsGetAsync)),
                _workspaceProduct,
                _applicationRequests,
                preferenceRequests,
                _documentRequests,
                _nativeProductFiles,
                _legacyLayouts,
                _pluginDispatcher,
                _tableComposition.Dispatcher,
                new DeviceSettingsRequestController(
                    _webBridge,
                    _workspaceSessionFilter,
                    () => _runtime.CurrentWorkspace),
                new GridPresentationRequestController(
                    _webBridge,
                    _workspaceSessionFilter,
                    new HostGridStateStore(Path.Combine(_productDataRoot, "grid-presentation"))),
                new HostCommandRequestController(
                    _webBridge, _workspaceSessionFilter,
                    new HostShortcutStore(Path.Combine(_productDataRoot, "commands")),
                    new WindowsHostCommandActions(this, () => _productGateway as IHostCommandExportGateway,
                        new WindowsNativeProductFileHost(this, () => [], _e2eControlsDir, _attachmentPreviewRoot, _attachmentPreview),
                        _e2eControlsDir), message => _readiness?.Trace(message)),
                new HostSourceImportRequestController(_webBridge, _workspaceSessionFilter,
                    new HostSourceImportActions(OpenSourceImportAsync)),
                new ClipboardRequestController(_webBridge, _workspaceSessionFilter, new WindowsTextClipboard()),
                TraceHostRequest, pluginPreservation: _pluginPreservation);

            _runtime.ClientReady += OnRuntimeClientReady;
            _runtime.RecoveryFailed += OnRuntimeRecoveryFailed;
            _runtime.BindingChanged += OnRuntimeBindingChanged;
            _workspaceSessions.Changed += OnWorkspaceSessionChanged;
            _viewModel = new MainWindowViewModel(
                _runtime,
                _webBridge,
                stopPlugins: StopAllPluginSurfaces,
                returnToPlatform: ReturnToPlatformFromNativeChrome,
                managePlugins: ManagePluginsFromNativeChrome,
                recoverRenderer: RecoverRendererAsync);
            _viewModel.PropertyChanged += OnViewModelPropertyChanged;
            DataContext = _viewModel;
            // Native plugin chrome visibility follows the live surface registry;
            // the Changed event can fire from non-UI threads, so hop to the
            // dispatcher before touching the view model.
            _pluginResources.SurfacesChanged += UpdateNativePluginChrome;
            UpdateNativePluginChrome();

            SourceInitialized += (_, _) =>
            {
                var source = (System.Windows.Interop.HwndSource?)PresentationSource.FromVisual(this)
                    ?? throw new InvalidOperationException("无法绑定原生窗口菜单。");
                ApplyCaptionColor(source.Handle, _appearance.Projection);
                NativeSystemMenuEntry.BeginApplicationGroup(source);
                _rendererRecoveryMenu = new RendererRecoveryMenu(source, _viewModel.RecoverRendererCommand);
                _githubAuthorizationMenu = new NativeSystemMenuEntry(
                    source, NativeSystemMenuEntry.GitHubAuthorizationCommandId,
                    NativeSystemMenuEntry.GitHubAuthorizationLabel, ShowGitHubPrivateReleaseAuthorization);
            };
            Loaded += OnLoaded;
            Closing += OnClosing;
            Closed += OnClosed;
            Application.Current.SessionEnding += OnSessionEnding;
            ApplyAppearanceResources(_appearance.Projection);
            _appearance.ProjectionChanged += OnAppearanceProjectionChanged;
            ApplyAppPreferences(_applicationRequests.CurrentPreferences);
            // UI-driven E2E stays visible. The explicit tray-lifecycle submode is
            // allowed to exercise the production auto-start visibility policy;
            // its harness observes fixed host state files instead of clicking UI.
            _startHidden = (!startup.TestMode || startup.TestModeTrayLifecycle)
                && StartupVisibilityPolicy.ShouldStartHidden(
                    startup.AutoStart,
                    _applicationRequests.CurrentPreferences.MinimizeToTrayOnClose);
            if (_e2eControlsDir is not null)
            {
                StartDocumentNativeObservation();
                _testModeHost = new TestModeHostController(
                    _e2eControlsDir,
                    new TestModeHost(
                        () => Volatile.Read(ref _closing) == 0
                            && !Dispatcher.HasShutdownStarted
                            && !Dispatcher.HasShutdownFinished,
                        action =>
                        {
                            _ = Dispatcher.BeginInvoke(
                                async () => await action().ConfigureAwait(true));
                        },
                        RequestExit,
                        Close,
                        async (workspaceId, cancellationToken) =>
                        {
                            _ = await _workspaceProduct.OpenAsync(
                                workspaceId,
                                WorkspaceOpenMode.Writable,
                                switching: false,
                                cancellationToken);
                        },
                        () => new TestModeHostState(
                            IsVisible,
                            _trayIcon?.Visible == true,
                            _workspaceSessions.Current),
                        message => _readiness?.Trace(message)),
                    () => _session.Token,
                    RunTestModeSourceImportAsync);
            }
        }
        catch
        {
            // Construction has no Loaded/Closed lifetime yet; use the same owned teardown.
            OnClosed(this, EventArgs.Empty);
            throw;
        }
    }

    private Task<JsonElement> RunTestModeSourceImportAsync(string scenario, CancellationToken token)
    {
        // This callback is installed only by the TestMode + controls-dir gate.
        // It uses the current runtime's existing task owner, never a private
        // sidecar client or a parallel task registry.
        if (_e2eControlsDir is null || !HasCurrentProductGateways() || !_workspaceSessions.Current.Writable)
            throw new InvalidOperationException("Test source import requires the current test workspace.");
        ProductSidecarGenerationSnapshot snapshot = _runtime.CaptureProductSidecarGeneration()
            ?? throw new BackendUnavailableException("Test workspace Go generation is unavailable.");
        if (snapshot.RuntimeAuthority is not ProductionWorkspaceRuntime runtime)
            throw new InvalidOperationException("Test workspace runtime is unavailable.");
        return TestModeSourceImport.RunAsync(scenario, snapshot, runtime.DataIoTasks, _workspaceSessionFilter, token);
    }

    private async void OnLoaded(object sender, RoutedEventArgs args)
    {
        try
        {
            _readiness?.Trace("MainWindow: starting global shell");
            _shellBootstrapResult = await _shellBootstrap.StartAsync();
            _viewModel.MarkShellLoaded();
            _readiness?.Trace("MainWindow: loading shell renderer");
            await _viewModel.StartAsync();
            if (_viewModel.State == StartupState.Faulted)
            {
                Exception? error = _viewModel.LastStartupError;
                _webBridge.PostNotification(
                    "host.startupStateChanged",
                    new
                    {
                        phase = "faulted",
                        stage = "runtime",
                        detail = "全局界面加载失败，可重试。",
                        canRetry = true,
                        canCancel = false,
                    });
                _readiness?.WriteError(
                    error is null
                        ? "Product runtime startup failed."
                        : $"Product runtime startup failed: {error.GetType().Name}: {error.Message}");
            }
        }
        catch (Exception exception)
        {
            _readiness?.Trace(
                $"MainWindow: product runtime startup failed: {exception}");
            _readiness?.WriteError(
                $"Product runtime startup failed: {exception.GetType().Name}: " +
                exception.Message);
        }
    }

    private void OnAppearanceProjectionChanged(HostThemeProjection projection)
    {
        ApplyAppearanceResources(projection);
        // The same projection is the renderer's only system-appearance source;
        // the renderer never re-derives it from matchMedia.
        PostAppearanceSnapshot(projection);
    }

    private void ApplyAppearanceResources(HostThemeProjection projection)
    {
        HostThemeResources.Apply(Application.Current.Resources, projection);
        HostThemeResources.Apply(Resources, projection);
        var background = (System.Windows.Media.SolidColorBrush)
            Application.Current.Resources[HostThemeResources.WindowBackgroundBrushKey];
        if (PresentationSource.FromVisual(this) is System.Windows.Interop.HwndSource source)
            ApplyCaptionColor(source.Handle, projection);
        var color = background.Color;
        AppWebView.DefaultBackgroundColor = System.Drawing.Color.FromArgb(
            color.A, color.R, color.G, color.B);
    }

    private void ApplyCaptionColor(IntPtr hwnd, HostThemeProjection projection)
    {
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000)) return;
        var surface = (System.Windows.Media.SolidColorBrush)Resources[HostThemeResources.SurfaceBackgroundBrushKey];
        var color = surface.Color;
        // DWMWA_COLOR_DEFAULT restores the system palette in high contrast.
        uint caption = projection.HighContrast ? 0xFFFFFFFFu : (uint)(color.R | color.G << 8 | color.B << 16);
        _ = DwmSetWindowAttribute(hwnd, 35 /* DWMWA_CAPTION_COLOR */, ref caption, sizeof(uint));
    }

    [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref uint value, int size);

    private void PostAppearanceSnapshot(HostThemeProjection projection) =>
        _webBridge.PostNotification(
            AppSettingsWireMethods.AppearanceChanged,
            new AppSettingsAppearanceChanged(
                projection.Preference,
                projection.Effective,
                projection.HighContrast));

    private void OnRuntimeClientReady()
    {
        if (Volatile.Read(ref _closing) != 0 || HasCurrentProductGateways()) return;
        ProductSidecarGenerationSnapshot? productSidecarGeneration =
            _runtime.CaptureProductSidecarGeneration();
        if (productSidecarGeneration is not null)
        {
            _ = TryReplaceProductSidecarGatewayAsync(
                productSidecarGeneration);
        }
    }

    private async Task BindProductGatewaysAsync(CancellationToken cancellationToken)
    {
        using var binding = CancellationTokenSource.CreateLinkedTokenSource(
            cancellationToken, _session.Token);
        ProductSidecarGenerationSnapshot snapshot = _runtime.CaptureProductSidecarGeneration()
            ?? throw new BackendUnavailableException("The workspace Sidecar generation is unavailable.");
        if (!await CompleteProductGatewayBindingAsync(
                _tableComposition.SidecarGatewayLifecycle.TryReplaceAsync(snapshot, binding.Token),
                () => ConfigureRpcGatewaysAsync(snapshot, binding.Token)).ConfigureAwait(false)
            || !HasCurrentProductGateways())
            throw new BackendUnavailableException("The workspace gateway binding was retired.");
    }

    private async Task TryReplaceProductSidecarGatewayAsync(
        ProductSidecarGenerationSnapshot snapshot)
    {
        try
        {
            await CompleteProductGatewayBindingAsync(
                _tableComposition.SidecarGatewayLifecycle.TryReplaceAsync(snapshot, _session.Token),
                () => ConfigureRpcGatewaysAsync(snapshot, _session.Token)).ConfigureAwait(true);
        }
        catch (OperationCanceledException) when (
            _session.IsCancellationRequested
            || Volatile.Read(ref _closing) != 0)
        {
        }
        catch (Exception exception)
        {
            const string code = "product_sidecar.gateway_binding_failed";
            _readiness?.Trace(
                $"{code}:{exception.GetType().Name}");
            _readiness?.WriteError(
                $"{code} ({exception.GetType().Name})");
        }
    }

    internal static async Task<bool> CompleteProductGatewayBindingAsync(
        Task<bool> sidecarBinding,
        Func<Task<bool>> configure)
    {
        // Both workspace.open and database.opened require the same installed generation.
        return await sidecarBinding.ConfigureAwait(false)
            && await configure().ConfigureAwait(false);
    }

    private bool HasCurrentProductGateways()
        => _productGateway is not null
            && _configuredProductBinding is { } configured
            && _runtime.CaptureHostProductRpcBinding() is { } current
            && configured.Matches(current);

    /// <summary>
    /// Resolves the session file broker backing controlled legacy-layout preservation exports. The
    /// Go-sidecar binding owns the broker; a Python client is never required
    /// and never started for native dashboard output.
    /// </summary>
    private string? ResolvePluginPackageCacheRoot(string projectKey)
    {
        WorkspaceRegistryEntryV2? workspace = _runtime.CurrentWorkspace;
        return workspace is not null && projectKey == $"local:{workspace.WorkspaceId:N}"
            ? Path.Combine(WorkspaceLayout.Paths(ProductionWorkspaceRuntimeFactory.RuntimeRoot(workspace)).Data,
                "state", "plugin-packages") : null;
    }

    private HostSessionFileBroker? ResolveLegacyLayoutBroker()
    {
        try
        {
            return _productGateway?.EnableHostFiles();
        }
        catch (Exception exception) when (
            exception is BackendUnavailableException or ObjectDisposedException)
        {
            return null;
        }
    }

    private async Task<bool> ConfigureRpcGatewaysAsync(
        ProductSidecarGenerationSnapshot snapshot,
        CancellationToken cancellationToken)
    {
        return await Dispatcher.InvokeAsync(() =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                return Volatile.Read(ref _closing) == 0 && TryConfigureRpcGateways(snapshot);
            }, System.Windows.Threading.DispatcherPriority.Normal, cancellationToken)
            .Task.ConfigureAwait(false);
    }

    private bool TryConfigureRpcGateways(ProductSidecarGenerationSnapshot snapshot)
    {
        HostProductRpcBinding? binding = _runtime.CaptureHostProductRpcBinding();
        if (binding is null || !binding.Matches(snapshot)) return false;
        ConfigureRpcGateways(binding);
        return true;
    }

    private void ConfigureRpcGateways(HostProductRpcBinding binding)
    {
        _authorityTransition.Transition(null);
        _tableComposition.TableGateway.Bind(binding);

        if (_productGateway is not null)
        {
            _tableComposition.Dispatcher.ClearProductDataGateway(_productGateway);
            _productGateway.TaskChanged -= OnProductTaskChanged;
            _productGateway.Dispose();
        }
        _productGateway = binding.CreateGateway(_workspaceSessionFilter);
        _productGateway.EnableHostFiles();
        _productGateway.TaskChanged += OnProductTaskChanged;
        binding.BindSourceImportCatalogRefresh(_productRealtime.RefreshCatalogAsync);
        _tableComposition.Dispatcher.SetProductDataGateway(_productGateway);


        if (_pluginGateway is not null)
        {
            _pluginDispatcher.ClearGatewayAfterAuthorityTransition(_pluginGateway);
            _pluginGateway.Dispose();
            _pluginGateway = null;
            _pluginClient = null;
        }

        _documentWorkspace?.Dispose();
        _documentWorkspace = new WorkspaceDocumentOsAdapter(
            CurrentWorkspaceDocumentBinding,
            new DocumentCapabilityStore(),
            _documentActions,
            new ShellDocumentPreview(new ShellPreviewHandlerResolver(), AppContext.BaseDirectory,
                _e2eControlsDir),
            _e2eControlsDir is null
                ? new WindowsLocalDocumentFilePicker()
                : new TestModeLocalDocumentFilePicker(_e2eControlsDir),
            _workspaceSessionFilter,
            new OpenXmlDocumentDiffEngine(),
            Path.Combine(_productDataRoot, "document-diff"),
            Path.Combine(AppContext.BaseDirectory, "resources", "document-diff", "VibeTable.DocumentDiff.Worker.exe"),
            new DocumentPreviewPane(
                bounds => AppWebView.IsVisible ? DocumentPreviewFrame.Create(AppWebView.Handle, bounds) : null,
                owner: Dispatcher));
        _tableComposition.Dispatcher.SetDocumentWorkspace(_documentWorkspace);
        _configuredProductBinding = binding;
        _authorityTransition.Transition(
            PluginProjectContext.FromSession(_workspaceSessions.Current),
            _session.Token);

        if (_router.IsReady
            && Volatile.Read(ref _rendererBootstrapCompleted) != 0
            && Volatile.Read(ref _updateHealthProbeInProgress) == 0)
        {
            PostRuntimeReady();
            OpenProductWorkspaceWhenReady();
        }
    }

    private async Task EnsurePluginGatewayAsync(CancellationToken token)
    {
        HostProductRpcBinding binding = _runtime.CaptureHostProductRpcBinding()
            ?? throw new BackendUnavailableException("Plugin runtime is unavailable.");
        JsonRpcClient client = await binding.EnsurePythonClientAsync(_workspaceSessionFilter, token)
            .ConfigureAwait(false);
        await Dispatcher.InvokeAsync(() =>
        {
            token.ThrowIfCancellationRequested();
            if (Volatile.Read(ref _closing) != 0
                || _configuredProductBinding is not { } current || !current.Matches(binding)
                || !binding.TryUsePython(client, () => true))
                throw new BackendUnavailableException("Plugin runtime was retired during startup.");
            if (ReferenceEquals(_pluginClient, client) && _pluginGateway is not null) return;
            IPluginRpcGateway? previous = _pluginGateway;
            _pluginGateway = new JsonRpcPluginGateway(client);
            _pluginClient = client;
            _pluginDispatcher.SetGatewayAfterAuthorityTransition(
                _pluginGateway, PluginProjectContext.FromSession(_workspaceSessions.Current));
            previous?.Dispose();
        }, System.Windows.Threading.DispatcherPriority.Normal, token).Task.ConfigureAwait(false);
    }

    private WorkspaceDocumentBinding? CurrentWorkspaceDocumentBinding()
    {
        WorkspaceRegistryEntryV2? workspace = _runtime.CurrentWorkspace;
        WorkspaceV2HttpGateway? gateway = _runtime.CurrentV2Gateway;
        WorkspaceV2SidecarCapabilities? capabilities =
            _runtime.CurrentCapabilities;
        WorkspaceSessionV2 session = _workspaceSessions.Current;
        if (workspace is null || gateway is null || capabilities is null ||
            session.WorkspaceId != workspace.WorkspaceId ||
            session.SessionEpoch == 0)
            return null;
        return new WorkspaceDocumentBinding(
            workspace.WorkspaceId,
            session.SessionEpoch,
            session.Writable,
            ProductionWorkspaceRuntimeFactory.RuntimeRoot(workspace),
            gateway,
            capabilities.RpcMethods)
        {
            ReplicaRoot = string.IsNullOrWhiteSpace(workspace.ActivityRoot) ? null : workspace.SelectedRoot,
            Phase = session.Phase,
        };
    }

    private void PostRuntimeReady()
    {
        _webBridge.PostNotification(
            "host.startupStateChanged",
            new
            {
                phase = "ready",
                stage = "runtime",
                detail = "本地数据服务已就绪。",
                canRetry = false,
                canCancel = false,
            });
    }

    private void OnRuntimeRecoveryFailed(Exception exception)
    {
        _readiness?.WriteError(
            $"Local data recovery failed: {exception.GetType().Name}");
        Dispatcher.BeginInvoke(() =>
        {
            _webBridge.PostNotification(
                "host.startupStateChanged",
                new
                {
                    phase = "faulted",
                    stage = "runtime",
                    detail = "本地数据服务恢复失败，可重试或切换工作区。",
                    canRetry = true,
                    canCancel = false,
                });
            if (_viewModel.State is StartupState.LoadingWeb or StartupState.Ready)
            {
                _viewModel.MoveToFaulted("Local data recovery failed.");
            }
        });
    }

    private async void OnWorkspaceSessionChanged(
        object? sender,
        WorkspaceSessionChangedEventArgs args)
    {
        if (Volatile.Read(ref _updateHealthProbeInProgress) != 0)
        {
            return;
        }
        PluginProjectContext? context = PluginProjectContext.FromSession(args.Session);
        if (_webBridge.PluginApi is { } surfaceApi) await surfaceApi.DrainAsync(context);
        if (Volatile.Read(ref _closing) != 0 || args.Session != _workspaceSessions.Current) return;
        _pluginDispatcher.SetWorkspaceContext(context);
        _authorityTransition.Transition(context, _session.Token);
        if (context is null)
        {
            _webBridge.PostNotification(
                "plugin.projectContext.unavailable",
                new { reason = "workspace-session-unavailable" });
        }
        _workspaceProduct.OnSessionChanged(args);
    }

    private void OnRuntimeBindingChanged()
    {
        if (Volatile.Read(ref _closing) != 0)
            return;
        Dispatcher.BeginInvoke(() =>
        {
            HostProductRpcBinding? binding = _runtime.CaptureHostProductRpcBinding();
            if (binding is not null)
            {
                bool sameGoBinding = _configuredProductBinding?.Matches(binding) == true;
                if (!sameGoBinding) _authorityTransition.Transition(null);
                _tableComposition.TableGateway.Bind(binding);
                if (binding.Client is null && _pluginGateway is not null)
                {
                    _pluginDispatcher.ClearGatewayAfterAuthorityTransition(_pluginGateway);
                    _pluginGateway.Dispose();
                    _pluginGateway = null;
                    _pluginClient = null;
                }
                return;
            }
            _tableComposition.TableGateway.Unbind();
            _authorityTransition.Transition(null);
            _webBridge.PostNotification(
                "plugin.projectContext.unavailable",
                new { reason = "backend-binding-unavailable" });
            if (_productGateway is not null)
            {
                _tableComposition.Dispatcher.ClearProductDataGateway(_productGateway);
                _productGateway.TaskChanged -= OnProductTaskChanged;
                _productGateway.Dispose();
                _productGateway = null;
            }
            if (_pluginGateway is not null)
            {
                _pluginDispatcher.ClearGatewayAfterAuthorityTransition(_pluginGateway);
                _pluginGateway.Dispose();
            }
            _pluginGateway = null;
            _documentWorkspace?.Dispose();
            _documentWorkspace = null;
        });
    }

    private void OnRendererProcessFailed(string reason)
    {
        // #482: a renderer fault triggers the single-flight renderer-only
        // recovery (seal surfaces → drain ≤6s → rebuild control → wait for the
        // real business app.ready). The full-restart retry remains available
        // when recovery itself fails.
        _ = RecoverRendererAsync($"renderer:{reason}");
    }

    /// <summary>Single-flight guard for the renderer-only recovery.</summary>
    private int _rendererRecoveryGate;

    /// <summary>
    /// Completed by <see cref="OnRendererReady"/> when the NEW renderer
    /// reaches the real business phase; recovery waits on it, never on a
    /// navigation event or a cached load task.
    /// </summary>
    private TaskCompletionSource? _rendererBusinessReady;

    /// <summary>
    /// #482 renderer-only recovery. The order is fixed: seal inbound routing,
    /// synchronously close every plugin surface (tokens die first, including
    /// surfaces that never issued a request), drain in-flight surface writes
    /// within 6s keeping unknown/success sticky, dispose the old WebView
    /// control, rebuild a fresh control in the same row (same environment/
    /// UDF), rebind and wait for the new renderer's real business app.ready
    /// before declaring success. The backend, workspace session and PocketBase
    // authority are untouched, and no plugin app is reopened automatically.
    /// </summary>
    private async Task RecoverRendererAsync(string reason)
    {
        if (Interlocked.Exchange(ref _rendererRecoveryGate, 1) == 1) return;
        try
        {
            // #482: capture the renderer generation at entry; if another
            // recovery already replaced the control while this handler waited
            // on its dispatcher hop, this run aborts instead of tearing down
            // the newer generation a second time.
            long generation = _webBridge.RendererGeneration;
            bool admitted = await Dispatcher.InvokeAsync(() => _viewModel.TryBeginRendererRecovery(
                rendererFailure: reason.StartsWith("renderer:", StringComparison.Ordinal)));
            if (!admitted || _webBridge.RendererGeneration != generation) return;
            // 1. Seal inbound host routing and retire realtime delivery so no
            // late emission reaches the new page.
            _webBridge.SealForRendererRecovery();
            // 2. Close every plugin surface token and keep this workspace on
            // manual opens after rebuild, then drain in-flight writes.
            _pluginDispatcher.RetireRendererSurfacesForRecovery();
            _readiness?.Trace($"Renderer recovery sealed plugin sessions; reason={reason}; generation={generation}");
            if (_webBridge.PluginApi is { } pluginApi)
            {
                await pluginApi.DrainAsync().ConfigureAwait(true);
            }
            // 3. Dispose the old control and rebuild a fresh one on the UI
            // thread; no BrowserProcessExited wait, no shared process kills.
            var businessReady = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            _rendererBusinessReady = businessReady;
            await Dispatcher.InvokeAsync(RebuildWebViewControl);
            // A fresh bootstrap delivers workspace/catalog after the new
            // app.ready; do not auto-reopen any plugin app.
            Interlocked.Exchange(ref _rendererBootstrapCompleted, 0);
            await _webBridge.LoadAsync(CancellationToken.None).ConfigureAwait(true);
            await businessReady.Task.WaitAsync(TimeSpan.FromSeconds(60)).ConfigureAwait(true);
            await Dispatcher.InvokeAsync(() => _viewModel.CompleteRendererRecovery());
        }
        catch (Exception ex)
        {
            string detail = $"界面恢复失败：{ex.Message}（可重试完整重启，或再次恢复）";
            await Dispatcher.InvokeAsync(() =>
            {
                _readiness?.Trace($"Renderer recovery failed: {ex}");
                if (_viewModel.State is StartupState.Ready or StartupState.LoadingWeb or StartupState.Faulted)
                {
                    _viewModel.FailRendererRecovery(detail);
                }
            });
        }
        finally
        {
            Interlocked.Exchange(ref _rendererBusinessReady, null);
            Interlocked.Exchange(ref _rendererRecoveryGate, 0);
        }
    }

    /// <summary>
    /// Disposes the current WebView control and creates a fresh instance in
    /// the webview row with the same bindings; the bridge re-runs its full
    /// hardening + resource interception during the next LoadAsync.
    /// </summary>
    private void RebuildWebViewControl()
    {
        _documentWorkspace?.Pane?.Close();
        var old = AppWebView;
        RootGrid.Children.Remove(old);
        _webBridge.AttachControl(null); // detach + retire the renderer generation
        try
        {
            old.Dispose();
        }
        catch (Exception ex)
        {
            // WebView teardown may already have released the underlying COM
            // objects; the trace keeps the failure visible instead of hiding
            // it, and the fresh control below remains the recovery guarantee.
            _readiness?.Trace($"Renderer recovery: disposing the old WebView failed: {ex.GetType().Name}");
        }
        var fresh = new Microsoft.Web.WebView2.Wpf.WebView2 { AllowExternalDrop = true };
        // Restore the exact shell bindings the XAML-declared control had, so
        // visibility keeps following the view model across generations.
        fresh.SetBinding(
            System.Windows.UIElement.VisibilityProperty,
            new System.Windows.Data.Binding(nameof(ViewModels.MainWindowViewModel.IsWebViewVisible))
            {
                Converter = new System.Windows.Controls.BooleanToVisibilityConverter(),
            });
        System.Windows.Controls.Grid.SetRow(fresh, 1);
        RootGrid.Children.Add(fresh);
        AppWebView = fresh;
        _webBridge.AttachControl(fresh);
    }

    /// <summary>
    /// Native 停止插件：retires plugin surfaces and rebuilds the renderer while
    /// preserving the workspace and backend.
    /// </summary>
    private void StopAllPluginSurfaces()
    {
        // Closing the control also stops a plugin CPU loop; token retirement
        // alone cannot stop code already executing in a frozen renderer.
        _ = RecoverRendererAsync("host-stop");
    }

    private void UpdateNativePluginChrome()
    {
        if (Dispatcher.CheckAccess())
        {
            if (Volatile.Read(ref _closing) == 0)
                _viewModel.SetPluginSurfaceActive(_pluginResources.HasActiveSurfaces);
            return;
        }
        // Read inside the dispatched callback: a queued hop captured earlier
        // must never overwrite a newer surface state. Shutdown races resolve
        // quietly — the discarded operation simply never runs.
        _ = Dispatcher.InvokeAsync(() =>
        {
            if (!Dispatcher.HasShutdownStarted && !Dispatcher.HasShutdownFinished)
                UpdateNativePluginChrome();
        });
    }

    private void ReturnToPlatformFromNativeChrome() => PostHostPluginChrome("returnPlatform");

    private void ManagePluginsFromNativeChrome() => PostHostPluginChrome("manage");

    /// <summary>
    /// Native-only entry (window system menu) for GitHub private repository
    /// authorization. The modal WPF dialog owns the PasswordBox; the WebView
    /// never sees the token and no bridge message exists for it. The trace
    /// only ever receives repository slugs.
    /// </summary>
    private void ShowGitHubPrivateReleaseAuthorization()
    {
        if (Volatile.Read(ref _closing) != 0 || Dispatcher.HasShutdownStarted)
        {
            return;
        }
        if (_githubAuthorization is not null && _githubAuthorization.IsLoaded)
        {
            _githubAuthorization.Activate();
            return;
        }
        _githubAuthorization = new GitHubPrivateReleaseAuthorizationWindow(
            _githubPrivateReleases,
            message => _readiness?.Trace(message))
        {
            Owner = this,
        };
        _githubAuthorization.Closed += (_, _) => _githubAuthorization = null;
        _githubAuthorization.ShowDialog();
    }

    private void PostHostPluginChrome(string action)
    {
        if (!_router.IsReady)
        {
            return; // A frozen/absent renderer cannot process the request; the
            // recovery button covers that path.
        }
        _webBridge.PostNotification("host.pluginChrome", new { action });
    }

    /// <summary>
    /// Shows the native confirmation for application/headless surface
    /// mutations. Scheduled through the dispatcher — never synchronously in
    /// the WebMessageReceived callback stack — and resolves through the
    /// dispatcher's single registry decision entry.
    /// </summary>
    private void OnPluginInteractionRequested(object? envelopePayload)
    {
        Dispatcher.BeginInvoke(() =>
        {
            NativeConfirmationRequest? pending = NativeConfirmationRequest.TryParse(envelopePayload);
            if (pending is null || !_pluginDispatcher.Tasks.RequiresNativeConfirmation(pending.RunId)) return;
            try
            {
                var window = NativePluginConfirmationWindow.TryCreate(
                    this,
                    envelopePayload,
                    request => _pluginDispatcher.ResolveInteractionForHostAsync(request),
                    request => _pluginDispatcher.Tasks.IsInteractionPending(request));
                if (window is null) return;
                window.Owner = this;
                window.Show();
            }
            catch (Exception error)
            {
                _readiness?.Trace($"Native plugin confirmation failed: {error.GetType().Name}");
                _ = _pluginDispatcher.ResolveInteractionForHostAsync(
                    new(pending.RunId, pending.InteractionId, "rejected"));
            }
        });
    }

    private void OnRoutedWebRequest(RoutedWebRequest request) =>
        _hostRequests.Dispatch(request);

    private void TraceHostRequest(RoutedWebRequest request)
    {
        if (request.Type.StartsWith("file.", StringComparison.Ordinal))
        {
            _readiness?.Trace(
                $"Attachment request routed; type={request.Type}; " +
                $"requestIdPresent={!string.IsNullOrWhiteSpace(request.RequestId)}");
        }
    }

    private void OnRendererReady(RendererReadyPhase phase)
    {
        _router.IsReady = true;
        _tableComposition.Dispatcher.RotateDocumentCapabilityEpoch();
        _pluginResources.CloseAllSurfaces();
        if (phase == RendererReadyPhase.Business)
        {
            var pending = Interlocked.Exchange(ref _rendererBusinessReady, null);
            pending?.TrySetResult();
        }
        if (_updateWorkspaceHealth is null)
        {
            CompleteRendererBootstrap();
        }
        TryWriteReadiness();
        _webBridge.Realtime.SetReady(phase);
        // Initial appearance snapshot rides the app.ready handshake: the
        // renderer subscribes before requesting, so nothing is missed.
        PostAppearanceSnapshot(_appearance.Projection);
    }

    private void CompleteRendererBootstrap()
    {
        if (Interlocked.Exchange(ref _rendererBootstrapCompleted, 1) != 0)
        {
            return;
        }
        _workspaceProduct.PostBootstrap();
        if (HasCurrentProductGateways())
        {
            PostRuntimeReady();
            OpenProductWorkspaceWhenReady();
        }
        else
        {
            _webBridge.PostNotification(
                "host.startupStateChanged",
                new
                {
                    phase = "starting",
                    stage = "shell",
                    detail = _shellBootstrapResult?.RegistryErrorCode is null
                        ? "工作区中心已就绪，请选择或创建工作区。"
                        : "工作区列表需要修复。",
                    canRetry = false,
                    canCancel = false,
                });
        }
    }

    private void RetryStartup()
    {
        Dispatcher.BeginInvoke(() =>
        {
            if (_viewModel.RetryCommand.CanExecute(null))
            {
                _viewModel.RetryCommand.Execute(null);
            }
        });
    }

    private void ApplyAppPreferences(AppPreferences preferences)
    {
        // Preference changes from the renderer flow back into the appearance
        // authority, which re-projects WPF resources and the renderer state.
        _appearance.SetPreferredTheme(preferences.Theme);
        if (!preferences.MinimizeToTrayOnClose)
        {
            if (_trayIcon is not null) _trayIcon.Visible = false;
            return;
        }

        EnsureTrayIcon().Visible = true;
    }

    private TrayIconController EnsureTrayIcon() =>
        _trayIcon ??= new TrayIconController(RestoreFromTray, RequestExit);

    private async void OnClosing(object? sender, CancelEventArgs args)
    {
        if (!WindowClosePolicy.ShouldMinimizeToTray(
                _applicationRequests.CurrentPreferences,
                _explicitExitRequested))
        {
            if (!_nativeCloseDrainCompleted && _webBridge.PluginApi is { HasWrites: true } surfaceApi)
            {
                args.Cancel = true;
                if (_nativeCloseDrainPending) return;
                _nativeCloseDrainPending = true;
                Hide();
                await Task.Yield();
                await surfaceApi.DrainAsync();
                _nativeCloseDrainCompleted = true;
                _nativeCloseDrainPending = false;
                Close();
            }
            return;
        }

        ApplyAppPreferences(_applicationRequests.CurrentPreferences);
        args.Cancel = true;
        Hide();
    }

    private void RestoreFromTray()
    {
        Dispatcher.BeginInvoke(() =>
        {
            Show();
            if (WindowState == WindowState.Minimized)
            {
                WindowState = WindowState.Normal;
            }
            Activate();
        });
    }

    private void RequestExit()
    {
        Dispatcher.BeginInvoke(() =>
        {
            _explicitExitRequested = true;
            Close();
        });
    }

    internal void ReportTestModeStartupVisibility()
        => _testModeHost?.ReportStartupVisibility(StartHidden);

    private void OnSessionEnding(object? sender, SessionEndingCancelEventArgs args)
    {
        _explicitExitRequested = true;
    }

    private void OpenProductWorkspaceWhenReady()
        => _tableComposition.ProductWorkspace.OpenWhenReady();

    private void OnProductTaskChanged(JsonElement change)
    {
        _webBridge.PostNotification("task.changed", change);
    }

    private void BeginDocumentDragOut(string path)
    {
        var data = new DataObject();
        data.SetData(DataFormats.FileDrop, new[] { path });
        RecordDocumentNativeDrag(path, "started", null);
        DragDropEffects effect = DragDrop.DoDragDrop(AppWebView, data, DragDropEffects.Copy);
        RecordDocumentNativeDrag(path, "completed", effect);
    }

    private void OnViewModelPropertyChanged(
        object? sender,
        PropertyChangedEventArgs args)
    {
        if (args.PropertyName == nameof(MainWindowViewModel.State))
        {
            if (_viewModel.State == StartupState.Ready)
            {
                _viewModel.DetailMessage = string.Empty;
            }
            TryWriteReadiness();
        }
    }

    private void TryWriteReadiness()
    {
        if (_viewModel.State != StartupState.Ready || !_router.IsReady)
        {
            return;
        }
        if (_updateActivation is null || _updateWorkspaceHealth is null)
        {
            _readiness?.WriteShellReady();
            return;
        }
        if (Interlocked.Exchange(ref _updateHealthProbeStarted, 1) != 0)
        {
            return;
        }
        Volatile.Write(ref _updateHealthProbeInProgress, 1);
        _ = ConfirmUpdateActivationAsync();
    }

    private async Task ConfirmUpdateActivationAsync()
    {
        try
        {
            _ = await _updateWorkspaceHealth!.ConfirmAsync(
                _updateActivation!,
                _session.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (_session.IsCancellationRequested)
        {
            // The settlement receives Failed with CancellationToken.None before
            // this cancellation is rethrown, so rollback remains durable.
        }
        catch (Exception exception)
        {
            _readiness?.Trace(
                $"Post-update workspace health probe failed: {exception}");
        }
        finally
        {
            bool probeSessionClosed =
                _workspaceSessions.Current.State == WorkspaceSessionState.Closed;
            if (probeSessionClosed)
            {
                Volatile.Write(ref _updateHealthProbeInProgress, 0);
                if (Volatile.Read(ref _closing) == 0)
                {
                    _ = Dispatcher.BeginInvoke(CompleteRendererBootstrap);
                }
            }
            else if (Volatile.Read(ref _closing) == 0)
            {
                // Keep the temporary runtime quarantined. CloseAsync restores
                // its read-only session after a failed stop, so normal product
                // bootstrap must not inherit that binding.
                _ = Dispatcher.BeginInvoke(() =>
                {
                    const string reason =
                        "更新后工作区健康探测无法关闭临时会话。";
                    _readiness?.Trace(reason);
                    _webBridge.PostNotification(
                        "host.startupStateChanged",
                        new
                        {
                            phase = "faulted",
                            stage = "runtime",
                            detail = reason,
                            canRetry = false,
                            canCancel = false,
                        });
                    if (_viewModel.State is StartupState.LoadingWeb or StartupState.Ready)
                    {
                        _viewModel.MoveToFaulted(reason);
                    }
                });
            }
        }
    }

    private void OnClosed(object? sender, EventArgs args)
    {
        if (Interlocked.Exchange(ref _closing, 1) != 0) return;
        _rendererRecoveryMenu?.Dispose();
        _githubAuthorizationMenu?.Dispose();
        _githubPrivateReleases.Clear();
        _webBridge.Realtime.Retire();
        _appearance.ProjectionChanged -= OnAppearanceProjectionChanged;
        HostThemeResources.Remove(Application.Current.Resources);
        HostThemeResources.Remove(Resources);
        _appearance.Dispose();
        _productRealtime?.DisposeAsync().AsTask().GetAwaiter().GetResult();
        _tableComposition?.DisposeSidecarGateway();
        _testModeHost?.Dispose();
        StopDocumentNativeObservation();
        Application.Current.SessionEnding -= OnSessionEnding;
        _trayIcon?.Dispose();
        _session.Cancel();
        _router.IsReady = false;
        _runtime.ClientReady -= OnRuntimeClientReady;
        _runtime.RecoveryFailed -= OnRuntimeRecoveryFailed;
        _runtime.BindingChanged -= OnRuntimeBindingChanged;
        _workspaceSessions.Changed -= OnWorkspaceSessionChanged;
        _pluginResources.SurfacesChanged -= UpdateNativePluginChrome;
        if (_viewModel is not null)
            _viewModel.PropertyChanged -= OnViewModelPropertyChanged;
        if (_productGateway is not null)
        {
            _tableComposition?.Dispatcher.ClearProductDataGateway(_productGateway);
            _productGateway.TaskChanged -= OnProductTaskChanged;
            _productGateway.Dispose();
        }
        _authorityTransition?.Dispose();
        _databaseOpens.Dispose();
        _tableComposition?.DisposeRequests();
        _pluginDispatcher.Dispose();
        _webBridge.PluginApi?.Dispose();
        _applicationRequests?.Dispose();
        _pluginGateway?.Dispose();
        _pluginResources.Dispose();
        _attachmentPreview.Dispose();
        _documentWorkspace?.Dispose();
        _tableComposition?.DisposeWorkspace();
        try
        {
            _workspaceProduct.DisposeAsync().AsTask()
                .Wait(TimeSpan.FromSeconds(10));
        }
        catch
        {
            // Session polling and transient package cleanup are best-effort.
        }
        _workspaceSessionFilter.Dispose();
        try
        {
            // Closed blocks the WPF dispatcher. Session shutdown must be able to
            // resume after stopping the backend and release the writer lease.
            Task.Run(async () => await _workspaceSessions.DisposeAsync().ConfigureAwait(false))
                .Wait(WorkspaceSessionShutdownTimeout);
        }
        catch
        {
            // Session teardown is best-effort during WPF shutdown.
        }
        try
        {
            _runtime.DisposeAsync().AsTask().Wait(TimeSpan.FromSeconds(8));
        }
        catch
        {
            // Process-tree cleanup is best-effort during WPF shutdown.
        }
        _session.Dispose();
        AppWebView.Dispose();
        try
        {
            Directory.Delete(_attachmentPreviewRoot, recursive: true);
        }
        catch (IOException)
        {
            // A preview handler may briefly retain a file handle during exit.
        }
        catch (UnauthorizedAccessException)
        {
            // Best-effort cleanup of the per-process preview cache.
        }
    }

    private sealed class SessionProductSourcePicker(
        WorkspaceSessionManager sessions) : IDatabasePicker
    {
        public Task<string?> PickDatabaseAsync()
            => Task.FromResult(
                sessions.Current.WorkspaceId is Guid workspaceId
                    ? $"local://workspace/{workspaceId:D}"
                    : null);
    }
}
