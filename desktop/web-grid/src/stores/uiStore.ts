import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { getLocale, setLocale, type Locale } from "@/i18n";

export type ThemeMode = "light" | "dark" | "system";
export type SystemBaseTheme = "light" | "dark";
export type AppView = "home" | "tables" | "imports" | "files" | "search" | "conflicts" | "plugins" | "settings";
/** Sections of the settings page; mirrors the settings view's closed nav set. */
export type SettingsSection = "general" | "calendar" | "storage" | "versions" | "fieldProtection" | "interaction" | "about";
export type StartupPage = "home" | "tables";
export type WorkspaceStartupPolicy = "lastWorkspace" | "workspaceCenter";
export type Palette = "blue" | "forest" | "plum";
export type DensityMode = "comfortable" | "compact";
export type DailyQuoteSource = "hitokoto" | "jinrishici" | "quotable" | "builtin";
export type DailyQuoteStyle = "mixed" | "inspiring" | "literary" | "philosophy" | "poetry" | "lighthearted";

/** Identity of a plugin-contributed application entry currently occupying the business viewport. */
export interface ActivePluginApp {
  readonly pluginId: string;
  readonly actionId: string;
  readonly installationId: string | null;
  readonly revision: number;
  readonly surfaceToken: string | null;
}

export const QUOTE_STYLES_BY_SOURCE: Readonly<Record<DailyQuoteSource, readonly DailyQuoteStyle[]>> = {
  hitokoto: ["mixed", "inspiring", "literary", "philosophy", "poetry", "lighthearted"],
  jinrishici: ["poetry"],
  quotable: ["mixed", "inspiring", "philosophy"],
  builtin: ["mixed", "inspiring"],
};

export interface RecentTable {
  readonly name: string;
  readonly openedAt: number;
}
const STARTUP_KEY = "vt:startup-page";
const WORKSPACE_STARTUP_POLICY_KEY = "vt:workspace-startup-policy";
const QUOTE_KEY = "vt:show-daily-quote";
const QUOTE_SOURCE_KEY = "vt:daily-quote-source";
const QUOTE_STYLE_KEY = "vt:daily-quote-style";
const CALENDAR_KEY = "vt:show-mini-calendar";
const ADMIN_FLOATING_KEY = "vt:admin-floating-button";
const ADMIN_CONFIRM_CLOSE_KEY = "vt:admin-confirm-close";
const ADMIN_RELEASE_IDLE_KEY = "vt:admin-release-idle";
const DENSITY_KEY = "vt:density";
const LEGACY_RECENT_KEY = "vt:recent-tables";
const LEGACY_MODIFIED_KEY = "vt:table-modified";

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Preferences remain valid for this session when storage is unavailable.
  }
}

function loadStartupPage(): StartupPage {
  return readStorage(STARTUP_KEY) === "tables" ? "tables" : "home";
}

function loadWorkspaceStartupPolicy(): WorkspaceStartupPolicy {
  return readStorage(WORKSPACE_STARTUP_POLICY_KEY) === "workspaceCenter"
    ? "workspaceCenter"
    : "lastWorkspace";
}

function loadDensity(): DensityMode {
  return readStorage(DENSITY_KEY) === "compact" ? "compact" : "comfortable";
}

function loadQuoteSource(): DailyQuoteSource {
  const stored = readStorage(QUOTE_SOURCE_KEY);
  if (stored === "hitokoto" || stored === "jinrishici" || stored === "quotable" || stored === "builtin") {
    return stored;
  }
  // A fresh/offline-first workspace must not contact a third-party service
  // before the user explicitly opts into an online quote source.
  return "builtin";
}

function loadQuoteStyle(source: DailyQuoteSource): DailyQuoteStyle {
  const stored = readStorage(QUOTE_STYLE_KEY) as DailyQuoteStyle | null;
  return stored && QUOTE_STYLES_BY_SOURCE[source].includes(stored)
    ? stored
    : QUOTE_STYLES_BY_SOURCE[source][0];
}

function recentKey(workspaceId: string | null): string {
  return workspaceId ? `vt:${workspaceId}:recent-tables` : LEGACY_RECENT_KEY;
}

function modifiedKey(workspaceId: string | null): string {
  return workspaceId ? `vt:${workspaceId}:table-modified` : LEGACY_MODIFIED_KEY;
}

function loadTableModified(workspaceId: string | null): Readonly<Record<string, number>> {
  try {
    const parsed = JSON.parse(readStorage(modifiedKey(workspaceId)) ?? "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, number> = {};
    for (const [name, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0) result[name] = value;
    }
    return result;
  } catch {
    return {};
  }
}

function loadRecentTables(workspaceId: string | null): RecentTable[] {
  try {
    const parsed = JSON.parse(readStorage(recentKey(workspaceId)) ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is RecentTable =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as RecentTable).name === "string" &&
          typeof (item as RecentTable).openedAt === "number",
      )
      .slice(0, 5);
  } catch {
    return [];
  }
}

export const useUiStore = defineStore("ui", () => {
  const createModalOpen = ref(false);
  const deleteModalOpen = ref(false);
  const deleteTarget = ref<string | null>(null);
  const pastePanelOpen = ref(false);
  const shortcutsOpen = ref(false);
  // Theme presentation state. The Host is the only persisted-theme authority:
  // themeMode is the projected preference ("system" also serves as the
  // pre-projection display default), systemTheme/highContrast come from the
  // Host's system-appearance snapshot, and hostThemeSynced flips once a
  // snapshot arrived. Nothing here reads or writes localStorage "vt:theme".
  const themeMode = ref<ThemeMode>("system");
  const systemTheme = ref<SystemBaseTheme | null>(null);
  const effectiveTheme = computed<SystemBaseTheme>(() =>
    themeMode.value === "system" ? systemTheme.value ?? "light" : themeMode.value,
  );
  const highContrast = ref(false);
  const hostThemeSynced = ref(false);
  const startupPage = ref<StartupPage>(loadStartupPage());
  const workspaceStartupPolicy = ref<WorkspaceStartupPolicy>(
    loadWorkspaceStartupPolicy(),
  );
  const activeView = ref<AppView>(startupPage.value);
  // Plugin apps render in the business viewport on top of the platform views;
  // the fixed platform enum stays untouched (AC1: no Interface entity, the
  // identity is pluginId + contributed action id).
  const activePluginApp = ref<ActivePluginApp | null>(null);
  // Requested settings section for a deep link (e.g. home → 版本与恢复). The
  // settings view consumes it; the navigation is not complete until then.
  const requestedSettingsSection = ref<SettingsSection | null>(null);
  const requestedFieldProtectionPlugin = ref<string | null>(null);
  // Orders explicit navigation intents, including same-view and null-to-null departures.
  const navigationRevision = ref(0);
  function beginNavigation(): number { return ++navigationRevision.value; }
  const showDailyQuote = ref(readStorage(QUOTE_KEY) !== "false");
  const dailyQuoteSource = ref<DailyQuoteSource>(loadQuoteSource());
  const dailyQuoteStyle = ref<DailyQuoteStyle>(loadQuoteStyle(dailyQuoteSource.value));
  const showMiniCalendar = ref(readStorage(CALENDAR_KEY) !== "false");
  const adminFloatingButton = ref(readStorage(ADMIN_FLOATING_KEY) !== "false");
  const adminConfirmClose = ref(readStorage(ADMIN_CONFIRM_CLOSE_KEY) !== "false");
  const adminReleaseWhenIdle = ref(readStorage(ADMIN_RELEASE_IDLE_KEY) !== "false");
  const storedPalette = readStorage("vt:palette");
  const palette = ref<Palette>(storedPalette === "forest" || storedPalette === "plum" ? storedPalette : "blue");
  function setPalette(next: Palette): void {
    palette.value = next;
    writeStorage("vt:palette", next);
  }
  const density = ref<DensityMode>(loadDensity());
  const locale = ref<Locale>(getLocale());
  const workspaceNamespace = ref<string | null>(null);
  const recentTables = ref<RecentTable[]>(loadRecentTables(null));
  // Local (client-side) last-modified timestamps per physical collection name;
  // a presentation fallback for table descriptions, never an authority.
  const tableModified = ref<Readonly<Record<string, number>>>(loadTableModified(null));

  function openCreate(): void {
    createModalOpen.value = true;
  }
  function closeCreate(): void {
    createModalOpen.value = false;
  }
  function openDelete(name: string): void {
    deleteTarget.value = name;
    deleteModalOpen.value = true;
  }
  function closeDelete(): void {
    deleteModalOpen.value = false;
    deleteTarget.value = null;
  }
  function openPastePanel(): void {
    pastePanelOpen.value = true;
  }
  function closePastePanel(): void {
    pastePanelOpen.value = false;
  }
  function openShortcuts(): void {
    shortcutsOpen.value = true;
  }
  function closeShortcuts(): void {
    shortcutsOpen.value = false;
  }
  function setThemeMode(m: ThemeMode): void {
    // Local presentation projection only; persistence belongs to the Host
    // through the theme projection service (AppPreferences is the single
    // durable theme authority).
    themeMode.value = m;
  }
  function applyThemeProjection(projection: {
    preference: ThemeMode | null;
    effective: SystemBaseTheme;
    highContrast: boolean;
  }): void {
    themeMode.value = projection.preference ?? "system";
    systemTheme.value = projection.effective;
    highContrast.value = projection.highContrast;
    hostThemeSynced.value = true;
  }
  function navigate(view: AppView): void {
    beginNavigation();
    activeView.value = view;
    activePluginApp.value = null;
    // 任何新的导航都取代未消费的设置分区意图。
    requestedSettingsSection.value = null;
    requestedFieldProtectionPlugin.value = null;
  }
  function openSettings(section: SettingsSection, fieldProtectionPlugin: string | null = null): void {
    beginNavigation();
    activeView.value = "settings";
    activePluginApp.value = null;
    requestedFieldProtectionPlugin.value = section === "fieldProtection" ? fieldProtectionPlugin : null;
    requestedSettingsSection.value = section;
  }
  /** Clears a consumed settings deep-link request. */
  function settleSettingsSection(): void {
    requestedSettingsSection.value = null;
    requestedFieldProtectionPlugin.value = null;
  }
  function openPluginApp(app: ActivePluginApp): void {
    beginNavigation();
    activePluginApp.value = app;
  }
  function retirePluginApp(): void {
    activePluginApp.value = null;
  }
  function closePluginApp(): void {
    beginNavigation();
    retirePluginApp();
  }
  function setStartupPage(page: StartupPage): void {
    startupPage.value = page;
    writeStorage(STARTUP_KEY, page);
  }
  function setWorkspaceStartupPolicy(policy: WorkspaceStartupPolicy): void {
    workspaceStartupPolicy.value = policy;
    writeStorage(WORKSPACE_STARTUP_POLICY_KEY, policy);
  }
  function setShowDailyQuote(show: boolean): void {
    showDailyQuote.value = show;
    writeStorage(QUOTE_KEY, String(show));
  }
  function setDailyQuoteSource(source: DailyQuoteSource): void {
    dailyQuoteSource.value = source;
    writeStorage(QUOTE_SOURCE_KEY, source);
    if (!QUOTE_STYLES_BY_SOURCE[source].includes(dailyQuoteStyle.value)) {
      setDailyQuoteStyle(QUOTE_STYLES_BY_SOURCE[source][0]);
    }
  }
  function setDailyQuoteStyle(style: DailyQuoteStyle): void {
    if (!QUOTE_STYLES_BY_SOURCE[dailyQuoteSource.value].includes(style)) return;
    dailyQuoteStyle.value = style;
    writeStorage(QUOTE_STYLE_KEY, style);
  }
  function setShowMiniCalendar(show: boolean): void {
    showMiniCalendar.value = show;
    writeStorage(CALENDAR_KEY, String(show));
  }
  function setAdminFloatingButton(show: boolean): void {
    adminFloatingButton.value = show;
    writeStorage(ADMIN_FLOATING_KEY, String(show));
  }
  function setAdminConfirmClose(confirm: boolean): void {
    adminConfirmClose.value = confirm;
    writeStorage(ADMIN_CONFIRM_CLOSE_KEY, String(confirm));
  }
  function setAdminReleaseWhenIdle(release: boolean): void {
    adminReleaseWhenIdle.value = release;
    writeStorage(ADMIN_RELEASE_IDLE_KEY, String(release));
  }
  function setDensity(mode: DensityMode): void {
    density.value = mode;
    writeStorage(DENSITY_KEY, mode);
  }
  function setLanguage(next: Locale): void {
    locale.value = next;
    setLocale(next);
  }
  function setWorkspaceNamespace(workspaceId: string | null): void {
    beginNavigation();
    workspaceNamespace.value = workspaceId;
    recentTables.value = loadRecentTables(workspaceId);
    tableModified.value = loadTableModified(workspaceId);
    requestedSettingsSection.value = null;
    requestedFieldProtectionPlugin.value = null;
    // A different workspace has a different plugin catalog; a stale app view
    // must not survive the switch (AC4: no cross-workspace page retention).
    activePluginApp.value = null;
  }
  /** Records a local last-modified timestamp for a table (presentation only). */
  function touchTable(name: string, at: number = Date.now()): void {
    if (!name || tableModified.value[name] === at) return;
    const next = { ...tableModified.value, [name]: at };
    tableModified.value = next;
    writeStorage(modifiedKey(workspaceNamespace.value), JSON.stringify(next));
  }
  function rememberTable(name: string): void {
    const next = [
      { name, openedAt: Date.now() },
      ...recentTables.value.filter((item) => item.name !== name),
    ].slice(0, 5);
    recentTables.value = next;
    writeStorage(recentKey(workspaceNamespace.value), JSON.stringify(next));
  }

  return {
    createModalOpen,
    deleteModalOpen,
    deleteTarget,
    pastePanelOpen,
    shortcutsOpen,
    themeMode,
    effectiveTheme,
    systemTheme,
    highContrast,
    hostThemeSynced,
    startupPage,
    workspaceStartupPolicy,
    activeView,
    activePluginApp,
    requestedSettingsSection,
    requestedFieldProtectionPlugin,
    navigationRevision,
    beginNavigation,
    showDailyQuote,
    dailyQuoteSource,
    dailyQuoteStyle,
    showMiniCalendar,
    adminFloatingButton,
    adminConfirmClose,
    adminReleaseWhenIdle,
    density,
    locale,
    workspaceNamespace,
    recentTables,
    tableModified,
    openCreate,
    closeCreate,
    openDelete,
    closeDelete,
    openPastePanel,
    closePastePanel,
    openShortcuts,
    closeShortcuts,
    setThemeMode,
    applyThemeProjection,
    navigate,
    openSettings,
    settleSettingsSection,
    openPluginApp,
    retirePluginApp,
    closePluginApp,
    setStartupPage,
    setWorkspaceStartupPolicy,
    setShowDailyQuote,
    setDailyQuoteSource,
    setDailyQuoteStyle,
    setShowMiniCalendar,
    setAdminFloatingButton,
    setAdminConfirmClose,
    setAdminReleaseWhenIdle,
    setDensity,
    palette,
    setPalette,
    setLanguage,
    setWorkspaceNamespace,
    rememberTable,
    touchTable,
  };
});
