// Automatic Events Configuration
export interface AutoEventConfig {
  trackSessions?: boolean;
  trackScreenViews?: boolean;
  /** @deprecated **NOT IMPLEMENTED** — never read. `app_update` is manual-only
   *  via `trackAppUpdate()`. (DEP-01) */
  trackAppUpdates?: boolean;
  /** @deprecated **NOT IMPLEMENTED** — never read. The SDK emits no performance
   *  events. (DEP-01) */
  trackPerformance?: boolean;
  sessionTimeoutMs?: number;
}

// Deferred Deep Link Result (from Play Install Referrer on Android)
/**
 * @deprecated Only returned by getDeferredAttributionData(), which always returns null.
 */
export interface DeferredDeepLinkResult {
  url?: string;
  source?: string;
  fbclid?: string;
  ttclid?: string;
  gclid?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmContent?: string;
  utmTerm?: string;
  campaignId?: string;
  adsetId?: string;
  adId?: string;
}

/**
 * Core SDK Configuration
 *
 * @example
 * ```typescript
 * await Datalyr.initialize({
 *   apiKey: 'dk_your_api_key',
 *   debug: true,
 *   enableAutoEvents: true,
 *   enableAttribution: true,
 *   skadTemplate: 'ecommerce',
 * });
 * ```
 */
export interface DatalyrConfig {
  /** Required: API key from Datalyr dashboard (starts with 'dk_') */
  apiKey: string;

  /**
   * Optional: tell the SDK whether the person on this device already used the app
   * before it shipped DATALYR (e.g. a stored login token or a finished onboarding).
   * Read once, on the first SDK launch only; `true` wins over every other signal.
   * Return null/undefined when you cannot tell.
   */
  existingUserHint?: () => boolean | null | undefined;

  /** Optional: Workspace ID for multi-workspace setups */
  workspaceId?: string;

  /** Enable console logging for debugging. Default: false */
  debug?: boolean;

  /**
   * @deprecated **IGNORED — not read anywhere.** This is not an alias for
   * `endpoint`; setting it has no effect at all. Use `endpoint`. (DEP-01)
   *
   * Note `endpoint` itself is only honoured when `useServerTracking: false` —
   * otherwise http-client.ts hardcodes ingest.datalyr.com/track.
   */
  apiUrl?: string;

  /** API endpoint URL. Default: 'https://ingest.datalyr.com/track' */
  endpoint?: string;

  /** Use server-side tracking. Default: true */
  useServerTracking?: boolean;

  /** Maximum retry attempts for failed requests. Default: 3 */
  maxRetries?: number;

  /** Delay between retries in milliseconds. Default: 1000 */
  retryDelay?: number;

  /** Request timeout in milliseconds. Default: 15000 */
  timeout?: number;

  /** Number of events per batch. Default: 10 */
  batchSize?: number;

  /** Interval between automatic flushes in milliseconds. Default: 30000 */
  flushInterval?: number;

  /**
   * Maximum events kept for sending, for example while the phone is offline. Default: 1000.
   * When the queue is full, the oldest ordinary event makes room before installs, revenue
   * and identity events do.
   */
  maxQueueSize?: number;

  /**
   * @deprecated **IGNORED — not read anywhere.** Not an alias for
   * `maxQueueSize`; setting it has no effect. Use `maxQueueSize`. (DEP-01)
   */
  maxEventQueueSize?: number;

  /**
   * @deprecated **NOT IMPLEMENTED.** Stored and never read. There is no
   * Do-Not-Track or consent gate in the React Native SDK, and setting this does
   * NOT stop or limit collection — the only way to stop collection is to not
   * call `initialize()`. Honouring it means building a consent apparatus the
   * mobile SDKs do not have; the web SDK's `shouldTrack()` is the reference.
   * (DEP-01)
   */
  respectDoNotTrack?: boolean;

  /** Enable automatic event tracking (sessions, app lifecycle). Default: true */
  enableAutoEvents?: boolean;

  /** Enable attribution tracking (deep links, install referrer). Default: true */
  enableAttribution?: boolean;

  /**
   * Optional (iOS install lookup): an IPv4-only hostname (no scheme, no path) that serves
   * DATALYR's IP echo (`GET /attribution/ip-echo`). Unset or empty (the default) turns the
   * echo off and the SDK makes no such request. Even when set, the SDK asks only when the
   * install lookup's own miss answer says the workspace has it on, at most once per
   * install, never after an ATT refusal or on a match, and never inside initialize().
   */
  ipEchoHost?: string;

  /**
   * Optional (iOS install lookup): when the first lookup times out within the first hour
   * after install, send it once more in the background after `app_install`, as the iOS
   * SDK does. The retry spends no lookup attempt and never lengthens initialize().
   * Default: false.
   */
  deferredLookupTimeoutRetry?: boolean;

  /** Enable web-to-app attribution matching via email. Default: true */
  enableWebToAppAttribution?: boolean;

  /**
   * @deprecated **IGNORED — not read anywhere.** Not an alias for
   * `autoEventConfig`; setting it has no effect. Use `autoEventConfig`. (DEP-01)
   */
  autoEvents?: AutoEventConfig;

  /** Auto-events configuration */
  autoEventConfig?: AutoEventConfig;

  /**
   * @deprecated **IGNORED — not read anywhere.** Not an alias; setting it has no
   * effect. Use the top-level `maxRetries` and `retryDelay`. (DEP-01)
   */
  retryConfig?: {
    maxRetries: number;
    retryDelay: number;
  };

  /** SKAdNetwork template for automatic conversion value encoding (iOS only) */
  skadTemplate?: 'ecommerce' | 'gaming' | 'subscription';

}
// Event Types
export interface EventData {
  [key: string]: any;
  userId?: string;
  value?: number;
  currency?: string;
  screen?: string;
  app_version?: string;
  platform?: 'ios' | 'android' | 'windows' | 'macos' | 'web';
  os_version?: string;
  device_model?: string;
  app_build?: string;
  network_type?: string;
}

export interface DeviceContext {
  deviceId?: string;
  deviceInfo?: {
    model: string;
    manufacturer: string;
    osVersion: string;
    screenSize: string;
    timezone: string;
    locale?: string;
    carrier?: string;
    isEmulator?: boolean;
  };
}

export interface EventPayload {
  workspaceId: string;
  visitorId: string;
  anonymousId: string;  // Persistent anonymous identifier
  sessionId: string;
  eventId: string;
  eventName: string;
  eventData?: EventData;
  deviceContext?: DeviceContext;
  source: 'mobile_app';
  timestamp: string;
  userId?: string;
  userProperties?: Record<string, any>;
}

// identify() options
export interface IdentifyOptions {
  /**
   * The id is the app's own pre-login (guest) id, not a signed-in account.
   * Ignored while a signed-in (non-provisional) user is current. Every event sent
   * while it is the current user carries `$provisional_user_id: true`. The next
   * identify() with a real id replaces it WITHOUT the account-switch reset.
   */
  provisional?: boolean;
}

/** Receives provider attributes (`datalyr_id` etc.) from syncRevenueCatAttributes / syncSuperwallAttributes. */
export type ProviderAttributesHandler = (attributes: Record<string, string>) => void | Promise<void>;

// User Properties
export interface UserProperties {
  [key: string]: any;
  email?: string;
  name?: string;
  phone?: string;
  age?: number;
  gender?: string;
}

// SDK State
export interface SDKState {
  initialized: boolean;
  config: DatalyrConfig;
  visitorId: string;
  anonymousId: string;  // Persistent anonymous identifier
  sessionId: string;
  currentUserId?: string;
  userProperties: UserProperties;
  eventQueue: QueuedEvent[];
  isOnline: boolean;
}

export interface QueuedEvent {
  payload: EventPayload;
  timestamp: number;
  retryCount: number;
  // How many times this event has been pulled back out of the dead-letter store and
  // replayed. Bounds replay so a permanently-bad event can't loop forever.
  replayCount?: number;
  // Set on dead-letter entries that can never deliver (e.g. server 413 payload too
  // large). replayDeadLetter skips them; they are kept only for inspection.
  permanent?: boolean;
  // Network failures in a row on the tracking host; past TRACKING_HOST_FALLBACK_AFTER the
  // event is also tried on the normal host without its IDFA (see EventQueue).
  trackingHostFailures?: number;
  // Set on dead-letter entries that only had to make room in a full queue. They never failed,
  // so sending them again does not count as a replay.
  evicted?: boolean;
}

// App State - Updated for React Native 0.80
export type AppState = 'active' | 'background' | 'inactive' | 'unknown' | 'extension';
export type AppStateType = AppState;

// Network State
export interface NetworkState {
  isConnected: boolean;
  type: string;
}

// Device Information
export interface DeviceInfo {
  deviceId: string;
  model: string;
  manufacturer: string;
  osVersion: string;
  appVersion: string;
  buildNumber: string;
  bundleId: string;
  screenWidth: number;
  screenHeight: number;
  timezone: string;
  // Optional: the no-native-modules / DeviceInfo-throw fallbacks omit it rather than
  // hardcoding 'en-US' (which fabricated country='US' for every degraded install).
  locale?: string;
  carrier?: string;
  isEmulator: boolean;
}

// Attribution Data
export interface AttributionData {
  campaign?: string;
  source?: string;
  medium?: string;
  term?: string;
  content?: string;
  clickId?: string;
  installTime?: string;
}

// Third-Party Integration Attributes

/** Flat dictionary for Superwall's setUserAttributes() */
export type SuperwallAttributes = Record<string, string>;

/** Flat dictionary for RevenueCat's Purchases.setAttributes() */
export type RevenueCatAttributes = Record<string, string>;