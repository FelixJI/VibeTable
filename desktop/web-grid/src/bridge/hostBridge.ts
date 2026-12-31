import { watch } from "vue";
import {
  PRODUCT_RPC_PUBLIC_METHODS, PRODUCT_RPC_GLOBAL_METHODS,
} from "@/contracts/generated/productRpcCapabilities";
import { getActivePinia } from "pinia";
/**
 * HostBridge — a typed, whitelist-only bridge over `window.chrome.webview`.
 *
 * The bridge is deliberately NOT a generic forwarder. It exposes two surfaces:
 *
 *   - `request(type, payload)`  : web -> host request/response. Adds a unique
 *     `requestId`, posts `{type, requestId, payload}` via
 *     `window.chrome.webview.postMessage`, and returns a Promise that:
 *        * resolves on the matching `{type:<resultType>, requestId}` payload,
 *        * rejects  on `{type:"operation.failed", requestId}` payloads,
 *        * rejects  with a TimeoutError after its request-specific timeout;
 *          host-owned workspace lifecycle requests complete through the
 *          native state machine and are only abandoned when the bridge stops.
 *
 *   - `notify(type, payload)`   : fire-and-forget web -> host (no requestId),
 *     used for `app.ready` and other one-shot notifications.
 *
 *   - `on(type, handler)`       : subscribe to whitelisted host -> web events.
 *
 * Inbound safety:
 *   - Every inbound message is runtime-checked to be an object with a string
 *     `type` and optional `requestId`/`payload`. Malformed messages are dropped
 *     after invoking `onDiagnostic`.
 *   - Inbound `type`s are filtered against the closed whitelist of host
 *     message types; unknown types are dropped after `onDiagnostic`.
 *
 * Dependency injection: tests pass a `webview` shim and an optional
 * `generateRequestId` for deterministic IDs. In production, `createHostBridge()`
 * (no args) binds to `window.chrome.webview` if present.
 */

import {
  GridStateNumberError, jsonCellFields, parseGridStateJson, parseTableFrameJson,
  unavailableJsonCell, unverifiedFilterNumbers,
} from "@/contracts/gridStateJson";
import type {
  BridgeMessage,
  HostMessageType as SharedHostMessageType,
  HostPayloadMap as SharedHostPayloadMap,
  WebMessageType as SharedWebMessageType,
  WebPayloadMap as SharedWebPayloadMap,
  OperationFailedPayload,
} from "@/contracts";
import type {
  RuntimeDiagnosticsHostMessageType,
  RuntimeDiagnosticsHostPayloadMap,
  RuntimeDiagnosticsWebMessageType,
  RuntimeDiagnosticsWebPayloadMap,
} from "@/contracts/runtimeDiagnosticsContracts";
import type {
  AppPreferencesHostMessageType,
  AppPreferencesHostPayloadMap,
  AppPreferencesWebMessageType,
  AppPreferencesWebPayloadMap,
  AppearanceHostMessageType,
  AppearanceHostPayloadMap,
} from "@/contracts/appPreferencesContracts";
import {
  APP_PREFERENCES_HOST_MESSAGE_TYPES,
  APP_PREFERENCES_WEB_MESSAGE_TYPES,
  APPEARANCE_HOST_MESSAGE_TYPES,
  AppSettingsProtocolError,
  decodeAppPreferencesResult,
  decodeAppSettingsOperationFailed,
  decodeAppearanceChangedPayload,
} from "@/contracts/appPreferencesContracts";
import {
  HOST_BRIDGE_HOST_MESSAGE_TYPES,
  HOST_BRIDGE_RESPONSE_TYPE_OVERRIDES,
  HOST_BRIDGE_WEB_MESSAGE_TYPES,
} from "@/contracts/generated/hostBridgeCatalog";
import type {
  ReleaseUpdateHostMessageType,
  ReleaseUpdateHostPayloadMap,
  ReleaseUpdateWebMessageType,
  ReleaseUpdateWebPayloadMap,
} from "@/contracts/releaseUpdateContracts";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { useTableStore } from "@/stores/tableStore";
import { mayEndWorkspaceSession } from "@/workspace/workspaceSessionLifecycle";
import {
  configureWorkspaceWire,
  nextWorkspaceWire,
} from "@/services/workspaceWireAllocator";
import type {
  WorkspaceV2HostMessageType,
  WorkspaceV2HostPayloadMap,
  WorkspaceV2RequestPayload,
  WorkspaceV2WebMessageType,
  WorkspaceV2WebPayloadMap,
} from "@/contracts/workspaceV2Bridge";
import type {
  PreservationHostMessageType,
  PreservationRequestResults,
  PreservationHostPayloadMap,
  PreservationWebMessageType,
  PreservationWebPayloadMap,
} from "@/contracts/surfaceBridgeContracts";

import type {
  ClipboardHostMessageType,
  ClipboardHostPayloadMap,
  ClipboardWebMessageType,
  ClipboardWebPayloadMap,
} from "@/contracts/clipboardContracts";
import {
  CLIPBOARD_MESSAGE_MAX_BYTES,
  ClipboardOperationError,
} from "@/contracts/clipboardContracts";

type HostMessageType =
  | SharedHostMessageType
  | ClipboardHostMessageType
  | RuntimeDiagnosticsHostMessageType
  | AppPreferencesHostMessageType
  | AppearanceHostMessageType
  | ReleaseUpdateHostMessageType
  | PreservationHostMessageType
  | WorkspaceV2HostMessageType;
type HostPayloadMap =
  & SharedHostPayloadMap
  & ClipboardHostPayloadMap
  & RuntimeDiagnosticsHostPayloadMap
  & AppPreferencesHostPayloadMap
  & AppearanceHostPayloadMap
  & ReleaseUpdateHostPayloadMap
  & PreservationHostPayloadMap
  & WorkspaceV2HostPayloadMap;
type WebMessageType =
  | SharedWebMessageType
  | ClipboardWebMessageType
  | RuntimeDiagnosticsWebMessageType
  | AppPreferencesWebMessageType
  | ReleaseUpdateWebMessageType
  | PreservationWebMessageType
  | WorkspaceV2WebMessageType;
type WebPayloadMap =
  & SharedWebPayloadMap
  & ClipboardWebPayloadMap
  & RuntimeDiagnosticsWebPayloadMap
  & AppPreferencesWebPayloadMap
  & ReleaseUpdateWebPayloadMap
  & PreservationWebPayloadMap
  & WorkspaceV2WebPayloadMap;

const globalProductMethods = new Set<string>(PRODUCT_RPC_GLOBAL_METHODS);
const workspaceProductMethods = new Set<string>(PRODUCT_RPC_PUBLIC_METHODS.filter(
  method => !globalProductMethods.has(method),
));
const legacyWorkspaceRequests = new Set<string>([
  "table.queryRequested", "table.cursorRequested", "table.selected",
  "table.updateCellRequested", "table.insertRowRequested", "table.deleteRowsRequested",
  "table.previewPasteRequested", "table.applyPasteRequested",
  "history.queryRequested", "history.previewRestoreRequested", "history.applyRestoreRequested",
  "tableAdmin.verifyCreateRequested",
]);

/** Diagnostic emitted when an inbound message is dropped. */
export type DiagnosticKind =
  | "unknown-type"
  | "malformed"
  | "mismatched-response"
  | "orphaned-response";

export interface Diagnostic {
  readonly kind: DiagnosticKind;
  /** Present for `unknown-type`. */
  readonly type?: string;
  /** Human-readable detail. */
  readonly reason: string;
  /** The raw inbound value (best-effort). */
  readonly raw?: unknown;
}

/**
 * Narrow view of `window.chrome.webview`. Keeping this minimal avoids coupling
 * the bridge to the full WebView2 surface and makes the shim trivial in tests.
 */
export interface WebViewLike {
  postMessage: (message: unknown) => void;
  /** WebView2 native object channel; File objects never enter the JSON envelope. */
  postMessageWithAdditionalObjects?: (
    message: unknown,
    additionalObjects: readonly File[],
  ) => void;
  addEventListener: (
    type: "message",
    listener: (event: { readonly data: unknown }) => void,
  ) => void;
  removeEventListener: (
    type: "message",
    listener: (event: { readonly data: unknown }) => void,
  ) => void;
}

export interface HostBridgeOptions {
  /** WebView2 handle. Defaults to `window.chrome.webview` when omitted. */
  readonly webview?: WebViewLike;
  /** Per-request timeout in ms. Default 10_000. */
  readonly timeoutMs?: number;
  /**
   * Timeout for requests that open a host-owned path picker. The user's time
   * in a native dialog must not consume the ordinary RPC budget.
   * Default 30 minutes.
   */
  readonly nativePickerTimeoutMs?: number;
  /**
   * Native File-object delivery should be acknowledged almost immediately.
   * A shorter timeout lets the UI fall back to a host-owned picker when a
   * WebView runtime accepts the call but silently drops synthetic/unsupported
   * File objects.
   */
  readonly additionalObjectsTimeoutMs?: number;
  /** Deterministic requestId source (tests). Defaults to UUID-ish counter. */
  readonly generateRequestId?: () => string;
  /** Invoked for every dropped inbound message. No-op by default. */
  readonly onDiagnostic?: (d: Diagnostic) => void;
}

/** Error thrown on bridge timeout. */
export class BridgeTimeoutError extends Error {
  public override readonly name = "BridgeTimeoutError";
  public readonly requestId: string;
  public readonly messageType: string;
  public constructor(messageType: string, requestId: string, timeoutMs: number) {
    super(
      `HostBridge timeout: no response for "${messageType}" (requestId=${requestId}) after ${timeoutMs}ms`,
    );
    this.requestId = requestId;
    this.messageType = messageType;
  }
}

/** The renderer transport rejected a request synchronously before sending it. */
export class BridgeRequestNotSentError extends Error {
  public override readonly name = "BridgeRequestNotSentError";
  public constructor(
    public readonly messageType: string,
    public readonly requestId: string,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** Local settlement of a read owned by a draining workspace. */
export class BridgeRequestRetiredError extends DOMException {
  public constructor() { super("Workspace request retired.", "AbortError"); }
}

/** Error thrown when the host replies with `operation.failed`. */
export class BridgeOperationError extends Error {
  public override readonly name = "BridgeOperationError";
  public readonly code?: string;
  public readonly operation?: string;
  public constructor(payload: OperationFailedPayload) {
    super(payload.message);
    this.code = payload.code;
    this.operation = payload.operation;
  }
}

/**
 * Whitelist of host -> web event types that carry a payload the web layer
 * understands. Anything else is dropped after a diagnostic.
 */
const HOST_EVENT_TYPES: ReadonlySet<HostMessageType> = new Set<HostMessageType>([
  // Closed names come from the generated host-bridge message catalog;
  // the appPreferences/appearance projection stays owned by the
  // app-settings contract and is spread here.
  ...HOST_BRIDGE_HOST_MESSAGE_TYPES,
  ...APP_PREFERENCES_HOST_MESSAGE_TYPES,
  ...APPEARANCE_HOST_MESSAGE_TYPES,
]);

/**
 * Whitelist of web -> host message types that this layer is allowed to
 * produce. The bridge refuses to post anything outside this set.
 */
const WEB_MESSAGE_TYPES: ReadonlySet<WebMessageType> = new Set<WebMessageType>([
  ...HOST_BRIDGE_WEB_MESSAGE_TYPES,
  ...APP_PREFERENCES_WEB_MESSAGE_TYPES,
]);

// ---------------------------------------------------------------------------
// Pending request bookkeeping
// ---------------------------------------------------------------------------

interface Pending {
  readonly retirementScope?: { readonly workspaceId: string; readonly sessionEpoch: number };
  readonly messageType: WebMessageType;
  readonly responseTypes: ReadonlySet<HostMessageType>;
  readonly jsonFields?: ReadonlySet<string>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout> | null;
}

function clearPendingTimer(entry: Pending): void {
  if (entry.timer !== null) clearTimeout(entry.timer);
}

/**
 * Correlated response names implemented by the desktop host. Closed RPC
 * endpoints (including plugin endpoints) reply with their request
 * type; workflow endpoints use the explicit outcome names below.
 */
const RESPONSE_TYPE_OVERRIDES: Readonly<
  Partial<Record<WebMessageType, readonly HostMessageType[]>>
> = HOST_BRIDGE_RESPONSE_TYPE_OVERRIDES;

/** Settings-family replies are decoded against the generated app-settings
 * contract at the real bridge resolution point. A malformed success must
 * reject the pending request as a protocol error — never resolve — and the
 * error never claims the write was not committed. Other families keep their
 * existing decoding untouched. */
const RESPONSE_DECODERS: ReadonlyMap<string, (value: unknown) => unknown | null> =
  new Map([
    ["appPreferences.get", decodeAppPreferencesResult],
    ["appPreferences.update", decodeAppPreferencesResult],
  ]);

/** Pending requests whose operation.failed payloads are validated against
 * the generated app-settings failure contract. */
const SETTINGS_FAMILY_REQUESTS: ReadonlySet<string> =
  new Set(APP_PREFERENCES_WEB_MESSAGE_TYPES);

const HOST_PICKER_PREFIX = "host-picker://";
const WORKSPACE_BOOTSTRAP_METHODS = new Set([
  "workspace.create",
  "workspace.register",
  "workspace.relink",
]);
const HOST_OWNED_SCHEMA_LIFECYCLE_MESSAGES: ReadonlySet<WebMessageType> = new Set([
  "tableAdmin.createRequested",
  "tableAdmin.createFromDocumentsRequested",
  "tableAdmin.duplicateRequested",
  "tableAdmin.deleteRequested",
]);
// Requests whose terminal state the Host owns (native dialog, wizard, or a
// host-side lifecycle with its own timeout); the renderer arms no local
// wall-clock timer and only stop()/workspace retirement settle locally.
const HOST_OWNED_TERMINAL_STATE_MESSAGES: ReadonlySet<WebMessageType> = new Set([
  "sourceImport.open",
  "update.install",
  "file.previewRequested",
  "file.downloadRequested",
  // Both block on host-owned work (SaveFileDialog; paginated collection scan)
  // that can outlast any renderer budget; abandonment cancels explicitly via
  // legacyLayout.cancelRequested.
  "legacyLayout.exportRequested",
  "legacyLayout.reportRequested",
  "pluginPreservation.exportRequested",
  // A ready comparison owns a session. Let the host's cancellation budget
  // settle it so even a queued reply can be closed after the view leaves.
  "document.diffRequested",
  // Blocks on a native folder picker and then streams every page of the
  // comparison; the host reports a retired session as operation.failed.
  "document.diffExportRequested",
]);

function containsHostPickerSentinel(value: unknown): boolean {
  if (typeof value === "string") return value.startsWith(HOST_PICKER_PREFIX);
  if (Array.isArray(value)) return value.some(containsHostPickerSentinel);
  if (value && typeof value === "object") {
    return Object.values(value as Readonly<Record<string, unknown>>)
      .some(containsHostPickerSentinel);
  }
  return false;
}

function isWorkspaceBootstrapRequest(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return WORKSPACE_BOOTSTRAP_METHODS.has(
    String((value as Readonly<Record<string, unknown>>).method ?? ""),
  );
}

function isHostOwnedWorkspaceLifecycleRequest(value: unknown): boolean {
  if (!isPlainObject(value) || typeof value.method !== "string") return false;
  return mayEndWorkspaceSession(value.method);
}

function responseTypesFor(type: WebMessageType): ReadonlySet<HostMessageType> {
  const overrides = RESPONSE_TYPE_OVERRIDES[type];
  if (overrides) return new Set(overrides);
  // Product-data, relation/Lookup, attachment and plugin RPC replies
  // reuse the closed request type. Only accept that default when it is also a
  // declared host message type.
  return HOST_EVENT_TYPES.has(type as HostMessageType)
    ? new Set([type as HostMessageType])
    : new Set();
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface HostBridge {
  /** Begin listening to host `message` events. Idempotent. */
  start(): void;
  /** Stop listening. Idempotent. */
  stop(): void;
  /** Outbound request awaiting a matching response. */
  request<K extends RuntimeDiagnosticsWebMessageType>(
    type: K,
    payload: RuntimeDiagnosticsWebPayloadMap[K],
  ): Promise<RuntimeDiagnosticsHostPayloadMap[K]>;
  request<K extends ClipboardWebMessageType>(
    type: K,
    payload: ClipboardWebPayloadMap[K],
  ): Promise<ClipboardHostPayloadMap[K]>;
  request<K extends AppPreferencesWebMessageType>(
    type: K,
    payload: AppPreferencesWebPayloadMap[K],
  ): Promise<AppPreferencesHostPayloadMap[K]>;
  request<K extends ReleaseUpdateWebMessageType>(
    type: K,
    payload: ReleaseUpdateWebPayloadMap[K],
  ): Promise<ReleaseUpdateHostPayloadMap[K]>;
  request<K extends WorkspaceV2WebMessageType>(
    type: K,
    payload: WorkspaceV2WebPayloadMap[K],
  ): Promise<unknown>;
  request<K extends PreservationWebMessageType>(
    type: K,
    payload: PreservationWebPayloadMap[K],
  ): Promise<PreservationRequestResults[K]>;
  request<K extends SharedWebMessageType>(
    type: K,
    payload: SharedWebPayloadMap[K],
  ): Promise<K extends keyof SharedHostPayloadMap ? SharedHostPayloadMap[K] : unknown>;
  /** Expose correlation and synchronous transport admission; sent never claims a committed write. */
  requestWithHandle<K extends RuntimeDiagnosticsWebMessageType>(
    type: K,
    payload: RuntimeDiagnosticsWebPayloadMap[K],
  ): { readonly requestId: string; readonly sent: boolean; readonly promise: Promise<unknown> };
  requestWithHandle<K extends ReleaseUpdateWebMessageType>(
    type: K,
    payload: ReleaseUpdateWebPayloadMap[K],
  ): { readonly requestId: string; readonly sent: boolean; readonly promise: Promise<ReleaseUpdateHostPayloadMap[K]> };
  requestWithHandle<K extends WorkspaceV2WebMessageType>(
    type: K,
    payload: WorkspaceV2WebPayloadMap[K],
  ): { readonly requestId: string; readonly sent: boolean; readonly promise: Promise<unknown> };
  requestWithHandle<K extends PreservationWebMessageType>(
    type: K,
    payload: PreservationWebPayloadMap[K],
  ): { readonly requestId: string; readonly sent: boolean; readonly promise: Promise<PreservationRequestResults[K]> };
  requestWithHandle<K extends SharedWebMessageType>(
    type: K,
    payload: SharedWebPayloadMap[K],
  ): { readonly requestId: string; readonly sent: boolean; readonly promise: Promise<unknown> };
  /** Outbound fire-and-forget notification (no requestId). */
  notify<K extends RuntimeDiagnosticsWebMessageType>(
    type: K,
    payload: RuntimeDiagnosticsWebPayloadMap[K],
  ): void;
  notify<K extends WorkspaceV2WebMessageType>(
    type: K,
    payload: WorkspaceV2WebPayloadMap[K],
  ): void;
  notify<K extends PreservationWebMessageType>(
    type: K,
    payload: PreservationWebPayloadMap[K],
  ): void;
  notify<K extends SharedWebMessageType>(
    type: K,
    payload: SharedWebPayloadMap[K],
  ): void;
  /**
   * Post an envelope and DOM File objects over WebView2's native additional
   * objects channel. Returns false when the installed runtime lacks the API.
   */
  notifyWithAdditionalObjects<K extends RuntimeDiagnosticsWebMessageType>(
    type: K,
    payload: RuntimeDiagnosticsWebPayloadMap[K],
    additionalObjects: readonly File[],
  ): boolean;
  notifyWithAdditionalObjects<K extends SharedWebMessageType>(
    type: K,
    payload: SharedWebPayloadMap[K],
    additionalObjects: readonly File[],
  ): boolean;
  /**
   * Correlated native-file request. Returns null when WebView2 cannot carry
   * the supplied native objects, allowing a closed host-owned picker fallback.
   */
  requestWithAdditionalObjects<K extends SharedWebMessageType>(
    type: K,
    payload: SharedWebPayloadMap[K],
    additionalObjects: readonly File[],
  ): Promise<unknown> | null;
  /** Subscribe to a whitelisted host -> web event. Returns an unsubscribe fn. */
  on<K extends RuntimeDiagnosticsHostMessageType>(
    type: K,
    handler: (payload: RuntimeDiagnosticsHostPayloadMap[K]) => void,
  ): () => void;
  on<K extends AppPreferencesHostMessageType | AppearanceHostMessageType>(
    type: K,
    handler: (payload: (AppPreferencesHostPayloadMap & AppearanceHostPayloadMap)[K]) => void,
  ): () => void;
  on<K extends ReleaseUpdateHostMessageType>(
    type: K,
    handler: (payload: ReleaseUpdateHostPayloadMap[K]) => void,
  ): () => void;
  on<K extends WorkspaceV2HostMessageType>(
    type: K,
    handler: (payload: WorkspaceV2HostPayloadMap[K]) => void,
  ): () => void;
  on<K extends PreservationHostMessageType>(
    type: K,
    handler: (payload: PreservationHostPayloadMap[K]) => void,
  ): () => void;
  on<K extends SharedHostMessageType>(
    type: K,
    handler: (payload: SharedHostPayloadMap[K]) => void,
  ): () => void;
}

/**
 * Create a HostBridge. With no options, the bridge binds to
 * `window.chrome.webview` lazily; in jsdom (unit tests) the caller passes an
 * explicit `webview` shim.
 */
export function createHostBridge(options: HostBridgeOptions = {}): HostBridge {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const nativePickerTimeoutMs = options.nativePickerTimeoutMs
    ?? Math.max(timeoutMs, 30 * 60_000);
  const additionalObjectsTimeoutMs =
    options.additionalObjectsTimeoutMs ?? Math.min(timeoutMs, 1_500);
  const updateCheckTimeoutMs = Math.max(timeoutMs, 30_000);
  const workspaceBootstrapTimeoutMs = Math.max(timeoutMs, 60_000);
  // Verification waits for the directory lock and read under the same
  // 60-second SchemaLifecycleBudget. Allow time for the terminal message.
  const verifyCreateTimeoutMs = Math.max(timeoutMs, 75_000);
  // Native-bound work (command run, shortcut launch, remote plugin Release
  // inspection) has a 120-second host budget and always replies; the renderer
  // waits a little longer so a slow but healthy network keeps the plan id.
  const nativeBudgetTimeoutMs = Math.max(timeoutMs, 135_000);
  const onDiagnostic = options.onDiagnostic ?? (() => undefined);
  const generateRequestId =
    options.generateRequestId ?? defaultGenerateRequestId;

  // Pending requests keyed by requestId.
  const pending = new Map<string, Pending>();

  // Typed event handlers keyed by host event type.
  const handlers = new Map<HostMessageType, Set<(payload: unknown) => void>>();

  let boundListener: ((event: { readonly data: unknown }) => void) | null = null;
  let started = false;
  let unregisterEpochReset: (() => void) | null = null;

  const webview: () => WebViewLike = () => {
    if (options.webview) return options.webview;
    const wv =
      typeof window !== "undefined" &&
      (window as { chrome?: { webview?: WebViewLike } }).chrome?.webview;
    if (!wv) {
      throw new Error(
        "HostBridge: window.chrome.webview is unavailable. " +
          "Pass an explicit `webview` (e.g. in tests or outside WebView2).",
      );
    }
    return wv;
  };

  // -----------------------------------------------------------------------
  // Inbound dispatch
  // -----------------------------------------------------------------------

  const onHostMessage = (event: { readonly data: unknown }): void => {
    // Normalize the envelope shape. The C# host posts via
    // `CoreWebView2.PostWebMessageAsString(json)` (see MainWindow.xaml.cs),
    // so `event.data` arrives as a JSON *string* and must be parsed here.
    // `PostWebMessageAsJson` (and the object-based webview shims used in unit
    // tests) deliver an already-parsed object, which we pass through as-is.
    const data = event.data;
    if (typeof data === "string") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
        if (isPlainObject(parsed) && (parsed.type === "gridState.get" || parsed.type === "gridState.save")) {
          parsed = parseGridStateJson(data);
        } else {
          preserveTableJsonCells(parsed, data, pending);
          preserveTableFilterNumbers(parsed, data);
        }
      } catch (error) {
        if (error instanceof GridStateNumberError && isPlainObject(parsed)
          && typeof parsed.requestId === "string") {
          const entry = pending.get(parsed.requestId);
          if (entry?.responseTypes.has(parsed.type as HostMessageType)) {
            clearPendingTimer(entry);
            pending.delete(parsed.requestId);
            entry.reject(error);
          }
        }
        onDiagnostic({
          kind: "malformed",
          reason: error instanceof GridStateNumberError ? error.message : "inbound message string is not valid JSON",
          raw: data,
        });
        return;
      }
      handleMessage(parsed);
      return;
    }
    handleMessage(data);
  };

  function handleMessage(raw: unknown): void {
    // --- Structural validation -------------------------------------------
    if (!isPlainObject(raw)) {
      onDiagnostic({
        kind: "malformed",
        reason: "inbound message is not an object",
        raw,
      });
      return;
    }
    const typeCandidate = (raw as { type?: unknown }).type;
    if (typeof typeCandidate !== "string" || typeCandidate.length === 0) {
      onDiagnostic({
        kind: "malformed",
        reason: "inbound message missing string `type`",
        raw,
      });
      return;
    }
    // The C# host's PostReply serializes a null RequestId as `"requestId":null`
    // when a notify-based request (fire-and-forget, no requestId) fails. Treat
    // `null` the same as absent (not malformed) so failure broadcasts still
    // reach the handler fan-out below. A null requestId will NOT match any
    // pending request() (the `pending` Map is keyed by strings), so it falls
    // through to the fan-out path exactly like an absent requestId.
    const requestId = (raw as { requestId?: unknown }).requestId;
    if (
      requestId !== undefined &&
      requestId !== null &&
      typeof requestId !== "string"
    ) {
      onDiagnostic({
        kind: "malformed",
        reason: "inbound message `requestId` must be a string when present",
        raw,
      });
      return;
    }
    const payload = (raw as { payload?: unknown }).payload;

    const type = typeCandidate as string;

    if (type === "table.editRejected" && isPlainObject(payload)
      && Object.hasOwn(payload, "notSubmitted") && typeof payload.notSubmitted !== "boolean") {
      onDiagnostic({ kind: "malformed", reason: "mutation notSubmitted must be a boolean when present", raw });
      return;
    }

    // --- Whitelist filter -------------------------------------------------
    if (!HOST_EVENT_TYPES.has(type as HostMessageType)) {
      onDiagnostic({
        kind: "unknown-type",
        type,
        reason: `inbound message type "${type}" is not in the host whitelist`,
        raw,
      });
      return;
    }

    // --- Resolve pending request (if any) --------------------------------
    // A real string requestId belongs exclusively to the correlated RPC
    // domain. null (the PostReply-with-null shape) and undefined
    // (PostNotification shape) belong to the notification domain and fall
    // through to the handler fan-out below.
    if (typeof requestId === "string") {
      const entry = pending.get(requestId);
      if (entry) {
        if (type === "operation.failed") {
          clearPendingTimer(entry);
          pending.delete(requestId);
          // Settings-family failures are validated against the generated
          // app-settings contract: the host serializes unset metadata as
          // null (no WhenWritingNull), unknown string codes stay a safe
          // diagnosable failure, and a malformed failure (missing message /
          // wrong-typed metadata) settles as a protocol error with an
          // unknown outcome — never success, never a claim that a sent
          // update was not committed. Other families keep the generic
          // normalization untouched.
          if (SETTINGS_FAMILY_REQUESTS.has(entry.messageType)) {
            const decodedFailure = decodeAppSettingsOperationFailed(payload);
            if (decodedFailure === null) {
              entry.reject(
                new AppSettingsProtocolError(entry.messageType, requestId),
              );
              return;
            }
            entry.reject(new BridgeOperationError(decodedFailure));
            return;
          }
          entry.reject(
            new BridgeOperationError(
              normalizeFailure(payload),
            ),
          );
          return;
        }
        if (!entry.responseTypes.has(type as HostMessageType)) {
          onDiagnostic({
            kind: "mismatched-response",
            type,
            reason:
              `response type "${type}" does not match request type ` +
              `"${entry.messageType}" (requestId=${requestId}); expected: ` +
              `${[...entry.responseTypes].join(", ") || "<failure only>"}`,
            raw,
          });
          // Keep the request pending: a valid response or operation.failed may
          // still arrive, otherwise the existing timeout closes the request.
          return;
        }
        clearPendingTimer(entry);
        pending.delete(requestId);
        const responseDecoder = RESPONSE_DECODERS.get(type);
        if (responseDecoder) {
          const decoded = responseDecoder(payload);
          if (decoded === null) {
            entry.reject(new AppSettingsProtocolError(type, requestId));
            return;
          }
          entry.resolve(decoded);
          return;
        }
        entry.resolve(payload);
        // Note: for a request-response type we still ALSO fan out to handlers
        // only when the host uses it as a broadcast (no requestId). Since this
        // branch has a requestId, we return after resolving the request.
        return;
      }
      // A response for an already-settled or unknown request must never be
      // reinterpreted as a global notification. In particular, a late
      // operation.failed would otherwise contaminate unrelated UI stores.
      onDiagnostic({
        kind: "orphaned-response",
        type,
        reason:
          `inbound response has no pending request ` +
          `(requestId=${requestId})`,
      });
      return;
    }

    // A queued projection can arrive after the renderer has begun draining
    // its workspace. It must not restart consumers against that retiring epoch.
    if (type === "database.opened" && getActivePinia()) {
      const session = useWorkspaceSessionStore();
      if (session.enabled && session.isTransitioning) return;
    }

    // Settings pushes are decoded before fan-out: a malformed appearance
    // projection is dropped as malformed instead of reaching UI stores.
    let fanoutPayload = payload;
    if (type === "appearance.changed") {
      const decoded = decodeAppearanceChangedPayload(payload);
      if (decoded === null) {
        onDiagnostic({
          kind: "malformed",
          type,
          reason: "appearance.changed payload violates the app-settings wire contract",
          raw: payload,
        });
        return;
      }
      fanoutPayload = decoded;
    }

    // --- Fan out to typed handlers ---------------------------------------
    const set = handlers.get(type as HostMessageType);
    if (set) {
      for (const h of set) {
        try {
          h(fanoutPayload);
        } catch (err) {
          onDiagnostic({
            kind: "malformed",
            type,
            reason: `handler for "${type}" threw: ${
              err instanceof Error ? err.message : String(err)
            }`,
            raw: payload,
          });
        }
      }
    }
  }

  // -----------------------------------------------------------------------
  // Public surface
  // -----------------------------------------------------------------------

  function start(): void {
    if (started) return;
    boundListener = onHostMessage;
    webview().addEventListener("message", boundListener);
    started = true;
  }

  function observeWorkspaceRetirement(): void {
    if (unregisterEpochReset) return;
    const session = useWorkspaceSessionStore();
    unregisterEpochReset = watch(
      () => [session.activeWorkspaceId, session.sessionEpoch, session.isTransitioning, session.sessionState],
      () => {
        for (const [requestId, entry] of pending) {
          const scope = entry.retirementScope;
          if (!scope) continue;
          if (scope.workspaceId === session.activeWorkspaceId
            && scope.sessionEpoch === session.sessionEpoch
            && !session.isTransitioning
            && session.sessionState !== "closed" && session.sessionState !== "failed") continue;
          pending.delete(requestId);
          clearPendingTimer(entry);
          entry.reject(new BridgeRequestRetiredError());
          // Only protocol identity is exposed; diagnostics retain this actual
          // local settlement rather than inferring success from a missing reply.
          window.dispatchEvent(new CustomEvent("vibetable:bridge-request-retired", {
            detail: { requestId, requestType: entry.messageType, ...scope },
          }));
        }
      },
      { flush: "sync" },
    );
  }

  function stop(): void {
    if (!started || !boundListener) return;
    webview().removeEventListener("message", boundListener);
    boundListener = null;
    started = false;
    unregisterEpochReset?.();
    unregisterEpochReset = null;
    // Reject any still-pending requests so callers don't hang forever.
    for (const entry of pending.values()) {
      clearPendingTimer(entry);
      entry.reject(
        new BridgeTimeoutError(entry.messageType, "<bridge stopped>", timeoutMs),
      );
    }
    pending.clear();
  }

  function postEnvelope(env: BridgeMessage): void {
    if (!WEB_MESSAGE_TYPES.has(env.type as WebMessageType)) {
      throw new Error(
        `HostBridge: refusing to post non-whitelisted web message type "${env.type}"`,
      );
    }
    if (env.type.startsWith("clipboard.")
      && new TextEncoder().encode(JSON.stringify(env)).length > CLIPBOARD_MESSAGE_MAX_BYTES) {
      throw new ClipboardOperationError("tooLarge");
    }
    try {
      webview().postMessage(env);
    } catch (error) {
      if (env.requestId) throw new BridgeRequestNotSentError(env.type, env.requestId, error);
      throw error;
    }
  }

  function operationId(): string {
    if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
      return crypto.randomUUID();
    }
    const suffix = Math.floor(Math.random() * 0xffff_ffff)
      .toString(16)
      .padStart(12, "0");
    return `00000000-0000-4000-8000-${suffix}`;
  }

  function activeWorkspaceScope(): ReturnType<typeof nextWorkspaceWire> | undefined {
    try {
      const session = useWorkspaceSessionStore();
      if (
        !session.hasOpenWorkspace
        || !session.activeWorkspaceId
        || session.sessionEpoch < 1
      ) return undefined;
      configureWorkspaceWire(session.activeWorkspaceId, session.sessionEpoch);
      return nextWorkspaceWire(operationId());
    } catch {
      // HostBridge is also used in isolated tests without an active Pinia.
      return undefined;
    }
  }

  function outboundEnvelope(
    type: WebMessageType,
    payload: unknown,
    requestId?: string,
    nativeObjects?: true,
  ): BridgeMessage & { readonly scope?: ReturnType<typeof nextWorkspaceWire> } {
    if (type === "workspace.v2.request") {
      return {
        type,
        ...(requestId ? { requestId } : {}),
        ...(nativeObjects ? { nativeObjects } : {}),
        payload,
        wire: (payload as WorkspaceV2RequestPayload).wire,
      };
    }
    const scope = activeWorkspaceScope();
    return {
      type,
      ...(requestId ? { requestId } : {}),
      ...(nativeObjects ? { nativeObjects } : {}),
      ...(scope ? { scope } : {}),
      payload,
    };
  }

  function request<K extends WebMessageType>(
    type: K,
    payload: WebPayloadMap[K],
  ): Promise<unknown> {
    return requestWithHandle(type, payload).promise;
  }

  function requestWithHandle<K extends WebMessageType>(
    type: K,
    payload: WebPayloadMap[K],
  ): { readonly requestId: string; readonly sent: boolean; readonly promise: Promise<unknown> } {
    const requestId = generateRequestId();
    // Each export mode waits for a native folder picker and file delivery.
    // Its host result can arrive long after the clipboard request timeout.
    const fileExport = type === "document.transferRequested" && isPlainObject(payload)
      && "action" in payload && (payload.action === "export" || payload.action === "exportFolders" ||
        payload.action === "exportRevision" || payload.action === "exportRevisions");
    const retiresWithWorkspace = fileExport
      || type === "document.diffRequested" || type === "document.diffExportRequested"
      || type === "document.unlinkedRecordsRequested"
      || type === "document.recordPinsRequested"
      || type === "document.recordSelectionVersionRequested"
      || type === "pluginPreservation.exportRequested"
      || type === "legacyLayout.reportRequested"
      || type === "legacyLayout.exportRequested"
      || type === "settings.readWorkCalendar" || type === "gridState.get"
      || type === "lookup.query" || type === "lookup.valuePage"
      || type === "plugin.catalog.list" || type === "plugin.audit.list"
      || type === "plugin.audit.page"
      || type.startsWith("plugin.protection.")
      || type === "plugin.cleanup.listPending"
      || type.startsWith("command.") || type.startsWith("shortcut.")
      || type.startsWith("clipboard.")
      || workspaceProductMethods.has(type) || legacyWorkspaceRequests.has(type);
    if (retiresWithWorkspace && getActivePinia()) {
      const session = useWorkspaceSessionStore();
      // A watcher retires existing requests, but cannot admit new work during drain.
      if (session.enabled && (session.isTransitioning || !session.hasOpenWorkspace)) {
        return { requestId, sent: false, promise: Promise.reject(new BridgeRequestRetiredError()) };
      }
    }
    const env = outboundEnvelope(type, payload, requestId);
    const requestTimeoutMs: number | null = type === "update.check"
        ? updateCheckTimeoutMs
        : type === "workspace.v2.request" && isHostOwnedWorkspaceLifecycleRequest(payload)
          ? null
          : type === "workspace.v2.request" && containsHostPickerSentinel(payload)
            ? nativePickerTimeoutMs
          : type === "tableAdmin.verifyCreateRequested"
            ? verifyCreateTimeoutMs
          : HOST_OWNED_SCHEMA_LIFECYCLE_MESSAGES.has(type)
            ? null
          : fileExport || HOST_OWNED_TERMINAL_STATE_MESSAGES.has(type)
            ? null
          : type === "workspace.v2.request" && isWorkspaceBootstrapRequest(payload)
            ? workspaceBootstrapTimeoutMs
          : type === "command.run"
            || type === "shortcut.launch"
            || type === "plugin.install.github.inspect"
            ? nativeBudgetTimeoutMs
          : timeoutMs;
    let sent = false;
    const promise = new Promise<unknown>((resolve, reject) => {
      // Workspace open/switch may perform drain, protection and pre-open work
      // before the native 105-second activation budget begins. A renderer
      // wall-clock timer can therefore reject while the host still commits.
      // The native state machine owns completion; stop() still clears pending.
      const timer = requestTimeoutMs === null
        ? null
        : setTimeout(() => {
            if (pending.delete(requestId)) {
              reject(new BridgeTimeoutError(type, requestId, requestTimeoutMs));
            }
          }, requestTimeoutMs);
      const responseTypes = responseTypesFor(type);
      pending.set(requestId, {
        // Workspace controllers suppress stale replies; global/lifecycle requests still settle on Host.
        retirementScope: retiresWithWorkspace && env.scope
          ? { workspaceId: env.scope.workspaceId, sessionEpoch: env.scope.sessionEpoch }
          : undefined,
        messageType: type,
        responseTypes,
        jsonFields: type === "lookup.query" && getActivePinia()
          ? useTableStore().lookupJsonFields
          : responseTypes.has("table.editRejected") && getActivePinia()
            ? useTableStore().mutationJsonFields : undefined,
        resolve,
        reject,
        timer,
      });
      if (pending.get(requestId)?.retirementScope) observeWorkspaceRetirement();
      try {
        postEnvelope(env);
        sent = true;
      } catch (err) {
        if (timer !== null) clearTimeout(timer);
        pending.delete(requestId);
        reject(err);
      }
    });
    return { requestId, sent, promise };
  }

  function notify<K extends WebMessageType>(
    type: K,
    payload: WebPayloadMap[K],
  ): void {
    postEnvelope(outboundEnvelope(type, payload));
  }

  function notifyWithAdditionalObjects<K extends WebMessageType>(
    type: K,
    payload: WebPayloadMap[K],
    additionalObjects: readonly File[],
  ): boolean {
    if (!WEB_MESSAGE_TYPES.has(type)) {
      throw new Error(
        `HostBridge: refusing to post non-whitelisted web message type "${type}"`,
      );
    }
    const target = webview();
    if (!target.postMessageWithAdditionalObjects) return false;
    // The JSON-shaped envelope contains only the typed payload. File objects
    // travel exclusively in WebView2's native additionalObjects collection.
    try {
      target.postMessageWithAdditionalObjects(
        outboundEnvelope(type, payload, undefined, true),
        [...additionalObjects],
      );
      return true;
    } catch {
      // WebView2 rejects synthetic File objects that are not backed by a disk
      // path. Return the same capability signal as an unavailable native API;
      // the caller may use a closed host-owned picker flow.
      return false;
    }
  }

  function requestWithAdditionalObjects<K extends WebMessageType>(
    type: K,
    payload: WebPayloadMap[K],
    additionalObjects: readonly File[],
  ): Promise<unknown> | null {
    if (!WEB_MESSAGE_TYPES.has(type)) {
      throw new Error(
        `HostBridge: refusing to post non-whitelisted web message type "${type}"`,
      );
    }
    const target = webview();
    if (!target.postMessageWithAdditionalObjects) return null;
    const requestId = generateRequestId();
    const promise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(requestId)) {
          reject(
            new BridgeTimeoutError(
              type,
              requestId,
              additionalObjectsTimeoutMs,
            ),
          );
        }
      }, additionalObjectsTimeoutMs);
      pending.set(requestId, {
        messageType: type,
        responseTypes: responseTypesFor(type),
        resolve,
        reject,
        timer,
      });
    });
    try {
      target.postMessageWithAdditionalObjects(
        outboundEnvelope(type, payload, requestId, true),
        [...additionalObjects],
      );
      return promise;
    } catch {
      const entry = pending.get(requestId);
      if (entry) clearPendingTimer(entry);
      pending.delete(requestId);
      // Prevent an unhandled rejection: the pending promise was never exposed.
      promise.catch(() => undefined);
      return null;
    }
  }

  function on<K extends HostMessageType>(
    type: K,
    handler: (payload: HostPayloadMap[K]) => void,
  ): () => void {
    let set = handlers.get(type);
    if (!set) {
      set = new Set();
      handlers.set(type, set);
    }
    set.add(handler as (payload: unknown) => void);
    return () => {
      const s = handlers.get(type);
      if (s) {
        s.delete(handler as (payload: unknown) => void);
        if (s.size === 0) handlers.delete(type);
      }
    };
  }

  return {
    start,
    stop,
    request,
    requestWithHandle,
    notify,
    notifyWithAdditionalObjects,
    requestWithAdditionalObjects,
    on,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function defaultGenerateRequestId(): string {
  // Lightweight unique id. WebView2 bridges do not require cryptographic
  // randomness; monotonic counter + timestamp + random suffix is enough to
  // avoid collisions across reconnects.
  defaultCounter += 1;
  const rand =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2, 10);
  return `r${Date.now().toString(36)}-${defaultCounter}-${rand}`;
}
let defaultCounter = 0;

function containsJsonNumber(value: unknown): boolean {
  if (typeof value === "number") return true;
  if (Array.isArray(value)) return value.some(containsJsonNumber);
  return isPlainObject(value) && Object.values(value).some(containsJsonNumber);
}

function availableCell(value: unknown): unknown {
  if (value === unavailableJsonCell) return value;
  if (isPlainObject(value) || Array.isArray(value)) {
    for (const child of Object.values(value)) {
      if (availableCell(child) === unavailableJsonCell) return unavailableJsonCell;
    }
  }
  return value;
}

// Revive only user JSON cells, never row keys, revisions or ordinary numeric
// columns. A mutation receipt can replace an entire row after a text edit.
function preserveTableJsonCells(frame: unknown, data: string, pending: ReadonlyMap<string, Pending>): void {
  if (!isPlainObject(frame) || !isPlainObject(frame.payload)) return;
  const payload = frame.payload;
  let exact: Record<string, unknown> | undefined;
  function source(): Record<string, unknown> {
    return exact ??= (parseTableFrameJson(data) as { payload: Record<string, unknown> }).payload;
  }
  function restore(row: unknown, names: Iterable<string>, read: () => unknown): void {
    if (!isPlainObject(row)) return;
    for (const name of names) {
      if (!Object.hasOwn(row, name) || !containsJsonNumber(row[name])) continue;
      const precise = read();
      if (isPlainObject(precise)) row[name] = availableCell(precise[name]);
    }
  }
  if (frame.type === "table.datasetReady" || frame.type === "table.pageLoaded"
    || frame.type === "table.windowLoaded" || frame.type === "lookup.query") {
    if (!Array.isArray(payload.rows)) return;
    // Lookup columns describe the projections, not the scalar fields in each row.
    const names = frame.type === "lookup.query"
      ? typeof frame.requestId === "string" && pending.get(frame.requestId)?.jsonFields
      : Array.isArray(payload.columns) && jsonCellFields(payload.columns);
    if (!names || !names.size) return;
    payload.rows.forEach((row: unknown, i: number) =>
      restore(row, names, () => (source().rows as unknown[])[i]));
  } else if (frame.type === "table.editCommitted" || frame.type === "table.rowsInserted" || frame.type === "table.editRejected") {
    // A refresh can clear or replace the visible schema between send and reply.
    const names = typeof frame.requestId === "string"
      ? pending.get(frame.requestId)?.jsonFields
      : getActivePinia() ? useTableStore().mutationJsonFields : undefined;
    if (!names?.size) return;
    const key = frame.type === "table.rowsInserted" ? "row" : "currentRow";
    const row = payload[key];
    if (isPlainObject(row)) restore(row, names, () => source()[key]);
    if (typeof payload.column === "string" && names.has(payload.column)) {
      restore(payload, ["storedValue"], source);
    }
  }
}

function tablePredicate(frame: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(frame) || (frame.type !== "table.datasetReady" && frame.type !== "table.pageLoaded"
    && frame.type !== "table.windowLoaded")) return;
  const snapshot = isPlainObject(frame.payload) && frame.payload.querySnapshot;
  if (isPlainObject(snapshot) && isPlainObject(snapshot.normalizedQuery)) return snapshot.normalizedQuery;
}

function hasNumericValue(value: unknown): boolean {
  if (typeof value === "number") return true;
  if (Array.isArray(value)) return value.some(hasNumericValue);
  return isPlainObject(value) && (hasNumericValue(value.filters) || hasNumericValue(value.value));
}

function preserveTableFilterNumbers(parsed: unknown, data: string): void {
  const query = tablePredicate(parsed);
  if (!query || !hasNumericValue(query.filters)) return;
  try {
    const source = isPlainObject(parsed) && isPlainObject(parsed.payload) && parsed.payload.queryFilterSource;
    if (typeof source === "string" && JSON.stringify(JSON.parse(source)) === JSON.stringify(query.filters)) {
      query.filters = parseGridStateJson(source);
    } else {
      // Older hosts only include the query inside the complete page.
      const exact = tablePredicate(parseGridStateJson(data));
      if (exact) query.filters = exact.filters;
    }
  } catch (error) {
    if (!(error instanceof GridStateNumberError)) throw error;
    Object.defineProperty(query, unverifiedFilterNumbers, { value: true });
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function normalizeFailure(payload: unknown): OperationFailedPayload {
  if (
    isPlainObject(payload) &&
    typeof payload.message === "string"
  ) {
    return {
      message: payload.message,
      ...(typeof payload.code === "string"
        ? { code: payload.code }
        : {}),
      ...(typeof payload.operation === "string"
        ? { operation: payload.operation }
        : {}),
    };
  }
  return {
    message: "host reported operation.failed with no message",
  };
}

// Exposed for unit tests that want to drive inbound messages directly.
export interface HostBridgeTestHandle {
  handleMessage(raw: unknown): void;
}
