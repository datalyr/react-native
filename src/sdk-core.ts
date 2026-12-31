import { Platform, AppState } from 'react-native';
import {
  DatalyrConfig,
  EventData,
  UserProperties,
  IdentifyOptions,
  ProviderAttributesHandler,
  EventPayload,
  SDKState,
  AutoEventConfig,
  DeferredDeepLinkResult,
  DeviceInfo,
  DeviceContext,
} from './types';
// Identity, storage, device and network helpers come from the build's platform
// utilities (utils.ts for bare React Native, utils-expo.ts for Expo); see SDKPlatform.
import {
  deviceOsVersion,
  deviceModelName,
  debugLog,
  errorLog,
  warnAboutIgnoredOptions,
} from './utils';
import { setDebugLogging } from './debug-log';
import {
  purchaseProperties,
  addToCartProperties,
  viewContentProperties,
  initiateCheckoutProperties,
  completeRegistrationProperties,
  searchProperties,
  leadProperties,
} from './ecommerce-properties';
import { SDK_VERSION } from './version';
import {
  ASK_AGAIN_MAX_INSTALL_AGE_MINUTES,
  ASK_AGAIN_SPACING_MS,
  sendDeferredLookup,
  httpFailure,
} from './deferred-lookup-request';
import {
  appAccountTokenFromAnonymousId,
  installTimeString,
  shouldRetryAfterTimeout,
} from './install-signals';
import { IP_NOTE_FIELD, canRequestIpNote, ipNoteAsk, ipNoteLimit, requestIpNote } from './ip-note';
import { createHttpClient, HttpClient, utf8ByteLength } from './http-client';
import { createEventQueue, DEFAULT_MAX_QUEUE_SIZE, EventQueue } from './event-queue';
import { attributionManager, AttributionData, presentWebMatchIds, primaryClickIdType, attributionForEvent, removeAppUserIdsUnlessAuthorized, hasStoredAd, playReferrerHasAd, withoutAd, attStatusFrom, ATT_STATUS_NAMES, ATT_NOT_AUTHORIZED_REASON } from './attribution';
import { journeyManager } from './journey';
import { AutoEventsManager, EventMoment, Identity } from './auto-events';
import { ConversionValueEncoder, ConversionTemplates } from './ConversionValueEncoder';
import { SKAdNetworkBridge } from './native/SKAdNetworkBridge';
import { appleSearchAdsIntegration, playInstallReferrerIntegration } from './integrations';
import { AppleSearchAdsAttribution, AdvertiserInfoBridge, TrackingStartBridge, isNativeModuleAvailable } from './native/DatalyrNativeBridge';
import { networkStatusManager } from './network-status';
import { NATIVE_CALL_LIMIT_MS, withTimeLimit, TimeLimitError } from './time-limit';
import { serialisable } from './serialisable';
// Provider namespaces the server's webhooks join on `external_ids` (one list shared by
// both entry points; MUST match the server's list).
import { KNOWN_EXTERNAL_NAMESPACES } from './provider-namespaces';
import { PROVISIONAL_MARKER, provisionalFlagFor, isProvisionalFlagFor } from './provisional-identity';

// Largest serialized `eventData` accepted by track(). Ingest answers 413 above its body
// cap; dropping here (with a loud log) beats a queued event that can never deliver.
const MAX_EVENT_DATA_BYTES = 200_000;
// Largest user properties: $identify carries them twice, and must fit as well.
const MAX_USER_PROPERTIES_BYTES = 110_000;
const jsonBytes = (data: object): number => utf8ByteLength(JSON.stringify(data));
/** String(value), which throws for an object without a prototype. */
const asText = (value: unknown): string => {
  try {
    return String(value);
  } catch {
    return JSON.stringify(value) ?? '';
  }
};

/** Install answers that can come after app_install, and the event that then carries each one. */
const LATE_INSTALL_ANSWERS = [
  {
    event: '$asa_attribution',
    owedKey: 'ASA_FOLLOW_UP_OWED',
    pending: () => appleSearchAdsIntegration.isAvailable() && !appleSearchAdsIntegration.hasFetched(),
    answered: () => appleSearchAdsIntegration.hasFetched(),
    worthSending: () => appleSearchAdsIntegration.hasAttribution(),
    install: () => '',
  },
  {
    event: '$install_referrer',
    owedKey: 'PLAY_REFERRER_FOLLOW_UP_OWED',
    pending: () => playInstallReferrerIntegration.isAvailable() && !playInstallReferrerIntegration.hasAnswered(),
    answered: () => playInstallReferrerIntegration.hasAnswered(),
    worthSending: () => true,
    // For the event id: Android's backup brings the anonymous id to a new install.
    install: () => `_${attributionManager.installTimeMsValue()}`,
  },
] as const;

/** Events that carry Google Play's answer instead of a stored ad. */
const PLAY_REFERRER_EVENTS = ['app_install', '$install_referrer'];

/** The IPv4 note one install lookup brought: only for its own event, under the ids that asked. */
interface LookupNote {
  text: string;
  anonymousId: string;
  /** False once the ids changed or the SDK was stopped, also when it runs again. */
  isCurrent: () => boolean;
}
// Longest an attribution lookup's body may take after its headers arrived.
const LOOKUP_BODY_LIMIT_MS = 30_000;

/**
 * The platform-specific half of the SDK, injected by each entry point: the bare React
 * Native build passes utils.ts (react-native-device-info, netinfo), the Expo build passes
 * utils-expo.ts (expo-application, expo-device, expo-network). Everything else is shared.
 */
export interface PlatformUtils {
  getOrCreateVisitorId(): Promise<string>;
  getOrCreateAnonymousId(): Promise<string>;
  getOrCreateSessionId(): Promise<string>;
  touchSession(): Promise<void>;
  rotateAnonymousId(anonymousId?: string): Promise<string>;
  rotateVisitorId(visitorId?: string): Promise<string>;
  rotateSessionId(sessionId?: string): Promise<string>;
  generateSessionId(): string;
  createDeviceContext(): Promise<DeviceContext>;
  generateUUID(): string;
  getDeviceInfo(): Promise<DeviceInfo>;
  getNetworkType(): string;
  deriveCountryFromLocale(locale: string | undefined | null): string | null;
  validateEventName(eventName: string): boolean;
  normalizeEventName(eventName: string): string;
  validateEventData(eventData?: any): boolean;
  Storage: {
    getItem<T>(key: string): Promise<T | null>;
    setItem(key: string, value: any): Promise<void>;
    removeItem(key: string): Promise<void>;
  };
  STORAGE_KEYS: {
    VISITOR_ID: string;
    ANONYMOUS_ID: string;
    SESSION_ID: string;
    USER_ID: string;
    USER_PROPERTIES: string;
    USER_ID_PROVISIONAL: string;
    LAST_IDENTITY_HASH: string;
    DEFERRED_LOOKUP_NEEDS_ATT_STATUS: string;
    ASA_FOLLOW_UP_OWED: string;
    PLAY_REFERRER_FOLLOW_UP_OWED: string;
    ATT_ID_WITHHELD: string;
  };
}

export interface SDKPlatform {
  /** 'expo' adds `sdk_variant: 'expo'` to every event. */
  variant: 'bare' | 'expo';
  utils: PlatformUtils;
  /**
   * Send Platform.OS values other than ios/android as 'android' (bare). The Expo build
   * sends Platform.OS as is: the server maps anything but ios/android to app events of
   * that OS, and turning macOS/Windows/web into 'android' would misreport them.
   */
  normalizePlatformToAndroid: boolean;
  /**
   * Currency trackAddToCart / trackInitiateCheckout send when the caller passes none
   * (bare: 'USD'). Undefined sends no currency (Expo), so a conversion rule's own
   * currency applies server-side instead of a client-side guess.
   */
  defaultCommerceCurrency?: string;
}

/**
 * Per-build state that each build kept in its own class statics and module variables
 * before the two builds shared this core: the SKAdNetwork encoder and the
 * once-per-process warning latches (unconditional console.warn, not debug-gated).
 * Keyed by the concrete class, so the bare and Expo builds never share it.
 */
interface BuildState {
  conversionEncoder?: ConversionValueEncoder;
  debugEnabled: boolean;
  skadTemplateMissingWarned: boolean;
  nativeModulesMissingWarned: boolean;
  unknownNamespaceWarned: Set<string>;
}
const buildStates = new WeakMap<object, BuildState>();
function buildStateFor(ctor: object): BuildState {
  let s = buildStates.get(ctor);
  if (!s) {
    s = {
      debugEnabled: false,
      skadTemplateMissingWarned: false,
      nativeModulesMissingWarned: false,
      unknownNamespaceWarned: new Set<string>(),
    };
    buildStates.set(ctor, s);
  }
  return s;
}

// Once-per-install dedupe marker for the identify(email) web-attribution lookup. Module
// const (not a local in fetchAndMergeWebAttribution) so reset() can drop it.
const WEB_ATTRIBUTION_CHECKED_KEY = 'datalyr_web_attribution_checked';

/**
 * The SDK class shared by both entry points. Use `DatalyrSDK` from
 * '@datalyr/react-native' or '@datalyr/react-native/expo'; not exported from either.
 */
export class DatalyrSDKCore {
  protected state: SDKState;
  private httpClient: HttpClient;
  protected eventQueue: EventQueue;
  private autoEventsManager: AutoEventsManager | null = null;
  private appStateSubscription: any = null;
  // The deferred lookup currently running, so the launch run, an ATT grant and a
  // foreground never issue overlapping requests.
  private deferredLookupInFlight: Promise<void> | null = null;
  // The last lookup this launch was declined with att_not_authorized: re-run it when
  // ATT becomes authorized.
  private deferredLookupAwaitingAtt = false;
  // `$attribution_match` with reason att_not_authorized is reported once per launch.
  private attNotAuthorizedReported = false;
  // Set by a first-hour lookup timeout (unless deferredLookupTimeoutRetry is false); consumed
  // by startOwedTimeoutRetry().
  private owesTimeoutRetry = false;
  // The last lookup of this launch got no usable answer: ask again when the network returns or
  // the app comes forward (askDeferredLookupAgain).
  private deferredLookupFailed = false;
  private deferredLookupSentAt = 0;
  private askAgainTimer: ReturnType<typeof setTimeout> | null = null;
  // A lookup that was not sent for lack of a network is reported once per launch.
  private offlineLookupReported = false;
  // Who asked the last lookup of this launch. `left`: a signed-in user, who has logged out
  // since. In memory only.
  private deferredLookupAsker: (Omit<EventMoment, 'timestamp'> & { left: boolean }) | null = null;
  // The same for the lookups, also earlier ones, whose event waits for the IPv4 note.
  private ipNoteAskers = new Set<{ left: boolean }>();
  // Install answers that app_install went out without (LATE_INSTALL_ANSWERS), by event name.
  private followUpsOwed = new Set<string>();
  // A signed-in user left: what is still owed was about them, and is not sent for the next one.
  private followUpsDropped = false;
  private followUpsChecked: Promise<unknown> = Promise.resolve();
  /** The background timeout retry, when one was started (tests await it). */
  protected timeoutRetryTask: Promise<void> | null = null;
  /** The background send of a miss event that waits for the IPv4 note (tests await it). */
  protected ipNoteTask: Promise<void> | null = null;
  private networkStatusUnsubscribe: (() => void) | null = null;
  private cachedAdvertiserInfo: any = null;
  private initializing: boolean = false;
  // Counts starts and stops: tells an initialize() that is still waiting that it is outdated.
  private startRun = 0;
  // Counts reset()s: what began before one must not bring the user who left back after it.
  private resets = 0;
  private idsLoaded = false;
  // A reset() before the ids were loaded made the new ones; loading must not undo that.
  private idsFromReset = false;
  private resetsBeforeStart = 0;
  private identityStorage: Promise<unknown> = Promise.resolve();
  /** Events that arrived before initialize() completed. Flushed once init finishes. */
  private preInitQueue: Array<{ eventName: string; eventData?: EventData; moment?: EventMoment }> = [];
  /**
   * The current user id is the app's provisional (pre-login) id, not a signed-in
   * account. Persisted (STORAGE_KEYS.USER_ID_PROVISIONAL) with the user id.
   */
  private currentUserProvisional = false;
  /**
   * $identify payloads the SDK itself marked provisional. The marker is SDK-owned:
   * createEventPayload strips a caller-set `$provisional_user_id` and keeps it only for
   * the current provisional user or for these objects (a pre-init $identify is replayed
   * after a later real identify may have replaced the guest id).
   */
  private provisionalIdentifyPayloads = new WeakSet<object>();
  /**
   * Handlers registered by syncRevenueCatAttributes / syncSuperwallAttributes. Each
   * registration gets its own token, so an old unsubscribe never removes a newer one.
   */
  private providerAttributeHandlers: {
    revenuecat?: { handler: ProviderAttributesHandler; token: object };
    superwall?: { handler: ProviderAttributesHandler; token: object };
  } = {};
  /** A push is already scheduled for this provider (coalesces one operation's pushes). */
  private providerAttributePushScheduled = { revenuecat: false, superwall: false };
  private static readonly PRE_INIT_QUEUE_MAX = 50;
  /** Platform utilities (ids, storage, device, network) for this build. */
  private readonly u: PlatformUtils;
  private readonly variant: 'bare' | 'expo';
  private readonly normalizePlatformToAndroid: boolean;
  private readonly defaultCommerceCurrency?: string;

  constructor(platform: SDKPlatform) {
    this.u = platform.utils;
    this.variant = platform.variant;
    this.normalizePlatformToAndroid = platform.normalizePlatformToAndroid;
    this.defaultCommerceCurrency = platform.defaultCommerceCurrency;
    // Initialize state with defaults
    this.state = {
      initialized: false,
      config: {
        workspaceId: '',
        apiKey: '',
        debug: false,
        endpoint: 'https://ingest.datalyr.com/track',
        useServerTracking: true, // Default to server-side
        maxRetries: 3,
        retryDelay: 1000,
        batchSize: 10,
        flushInterval: 30000,
        maxQueueSize: DEFAULT_MAX_QUEUE_SIZE,
        respectDoNotTrack: true,
        enableAutoEvents: true,
        enableAttribution: true,
      },
      visitorId: '',
      anonymousId: '',  // Persistent anonymous identifier
      sessionId: '',
      userProperties: {},
      eventQueue: [],
      isOnline: true,
    };

    // Initialize HTTP client and event queue (will be properly set up in initialize)
    this.httpClient = createHttpClient(this.state.config.endpoint!);
    this.eventQueue = createEventQueue(this.httpClient);
  }

  /**
   * Initialize the SDK with configuration
   */
  async initialize(config: DatalyrConfig): Promise<void> {
    let run = 0;
    // destroy() (and an initialize() after it) can come while this one still waits for a slow
    // system service. It must then stop, not bring the SDK back or send app_install again.
    const stopped = () => run !== this.startRun;
    try {
      debugLog('Initializing Datalyr SDK...', { workspaceId: config.workspaceId });

      // Idempotent init: a repeat initialize() (hot-reload, re-login, double-call) must not
      // re-run — it would orphan the prior AppState + network subscriptions (the first
      // becomes unremovable), double-fire flush/$network_status_change, and emit a duplicate
      // session_start. Mirrors the iOS SDK's `guard !initialized`.
      if (this.state.initialized || this.initializing) {
        debugLog('SDK already initialized; ignoring repeat initialize()');
        return;
      }
      this.initializing = true;
      this.idsLoaded = false;
      run = ++this.startRun;
      setDebugLogging(config.debug === true);

      // Validate configuration
      if (!config.apiKey) {
        throw new Error('apiKey is required for Datalyr SDK');
      }
      
      // workspaceId is now optional (for backward compatibility)
      if (!config.workspaceId) {
        debugLog('workspaceId not provided, using server-side tracking only');
      }

      // Set up configuration
      this.state.config = { ...this.state.config, ...config };

      // surface options that are accepted and then ignored.
      warnAboutIgnoredOptions(config as Record<string, any>);

      // Tear down the placeholder queue built in the constructor BEFORE installing the
      // configured one. That placeholder has an empty apiKey, started its own 30s flush
      // timer, and loaded the persisted queue from the SAME storage key — left alive it
      // flushes leftover events through an empty-key client (→ 401 → dead-letter) and
      // races the real queue on storage. destroy() stops its timer for good.
      this.eventQueue.destroy();

      // Initialize HTTP client with server-side API
      this.httpClient = new HttpClient(this.state.config.endpoint || 'https://ingest.datalyr.com/track', {
        maxRetries: this.state.config.maxRetries || 3,
        retryDelay: this.state.config.retryDelay || 1000,
        timeout: this.state.config.timeout || 15000,
        apiKey: this.state.config.apiKey!,
        workspaceId: this.state.config.workspaceId,
        debug: this.state.config.debug || false,
        useServerTracking: this.state.config.useServerTracking ?? true,
      });
      // iOS blocks the privacy manifest's tracking domain unless tracking is authorized
      // when the request is sent, so the client reads the status then (before the queue
      // below loads and drains the stored events). Not on Android: no such block there.
      if (Platform.OS === 'ios') {
        this.httpClient.setTrackingAuthorizationProvider(() => this.liveTrackingStatus());
        // ...and lifts it only for processes started after tracking was allowed.
        this.httpClient.setTrackingStatusAtProcessStartProvider(() => TrackingStartBridge.statusAtProcessStart());
      }

      // Initialize event queue
      this.eventQueue = new EventQueue(this.httpClient, {
        maxQueueSize: this.state.config.maxQueueSize || DEFAULT_MAX_QUEUE_SIZE,
        batchSize: this.state.config.batchSize || 10,
        flushInterval: this.state.config.flushInterval || 30000,
        maxRetryCount: this.state.config.maxRetries || 3,
      });

      // install detection is lifecycle, not attribution — with
      // `enableAttribution: false` app_install used to never fire for ANY user.
      // It runs FIRST and alone, deliberately: detectInstall()'s upgrade guard
      // reads @datalyr/visitor_id etc. as evidence of a prior install, so it must
      // observe storage BEFORE the id creation below writes those very keys.
      // Inside the Promise.all it raced them and could suppress a real install.
      attributionManager.setDeepLinkHandler((params, url) => {
        void this.track('$deep_link', { ...params, deep_link_url: url, source: 'deep_link' });
      });
      await this.inIdentityOrder(() =>
        attributionManager.detectInstall({ existingUserHint: this.state.config.existingUserHint }));

      await this.inIdentityOrder(() => this.initializeIdsAndManagers());
      await this.identityStorage; // a reset() meanwhile

      // Record initial attribution to journey if this is a new session with attribution
      const initialAttribution = attributionManager.getAttributionData();
      // Any click id counts (was fbclid/gclid only), so a bare ?li_fat_id= / ?ttclid= /
      // ?aleid= link records a touch. alart is an app-user id, not a click.
      // Fresh only (port of the iOS SDK): attribution persists forever, so recording it on
      // every cold start appended a duplicate touchpoint and rolled the 90-day last-touch
      // expiry forward each launch. Record only when the capture time is newer than the last
      // recorded touch; 0 (persisted before this field existed) counts as not new.
      const capturedAt = initialAttribution.attribution_captured_at || 0;
      const lastTouchCapturedAt = journeyManager.getLastTouch()?.captured_at || 0;
      const isNewAttribution = capturedAt > 0 && capturedAt > lastTouchCapturedAt;
      if (isNewAttribution && (initialAttribution.utm_source || primaryClickIdType(initialAttribution) || initialAttribution.lyr)) {
        await journeyManager.recordAttribution(this.state.sessionId, {
          source: initialAttribution.utm_source || initialAttribution.campaign_source,
          medium: initialAttribution.utm_medium || initialAttribution.campaign_medium,
          campaign: initialAttribution.utm_campaign || initialAttribution.campaign_name,
          fbclid: initialAttribution.fbclid,
          gclid: initialAttribution.gclid,
          ttclid: initialAttribution.ttclid,
          gbraid: initialAttribution.gbraid,
          wbraid: initialAttribution.wbraid,
          twclid: initialAttribution.twclid,
          li_fat_id: initialAttribution.li_fat_id,
          sclid: initialAttribution.sclid,
          aleid: initialAttribution.aleid,
          // Every click id gets a type (was fbclid/gclid/ttclid only); those three keep
          // their precedence. Order lives in CLICK_ID_PRIMARY_ORDER (attribution.ts).
          clickIdType: primaryClickIdType(initialAttribution),
          lyr: initialAttribution.lyr,
        });
      }

      if (stopped()) return;

      // It starts below, once events are stored as they are tracked.
      if (this.state.config.enableAutoEvents) {
        this.autoEventsManager = new AutoEventsManager(
          async (eventName, eventData, moment) => { await this.trackAt(eventName, eventData, moment); },
          this.state.config.autoEventConfig,
          // Canonical session id getter — unifies session_start/end's session_id with the
          // wire context.session_id (state.sessionId).
          () => this.state.sessionId,
          () => this.identity()
        );
      }

      // Set up app state monitoring (also asynchronous)
      setTimeout(() => {
        try {
          if (!stopped()) this.setupAppStateMonitoring();
        } catch (error) {
          errorLog('Error setting up app state monitoring (non-blocking):', error as Error);
        }
      }, 50);

      // Initialize SKAdNetwork conversion encoder (synchronous, no await needed)
      if (config.skadTemplate) {
        const template = ConversionTemplates[config.skadTemplate];
        if (template) {
          this.build.conversionEncoder = new ConversionValueEncoder(template);
          this.build.debugEnabled = config.debug || false;

          if (this.build.debugEnabled) {
            debugLog(`SKAdNetwork encoder initialized with template: ${config.skadTemplate}`);
            debugLog(`SKAdNetwork bridge available: ${SKAdNetworkBridge.isAvailable()}`);
          }
        }
      }

      await this.initializePlatformIntegrations(config, stopped);

      // Cache advertiser info (IDFA/GAID, ATT status) once at init to avoid per-event native bridge calls
      const cachedBefore = this.cachedAdvertiserInfo;
      await this.withinStartup('Reading the advertising id', AdvertiserInfoBridge.getAdvertiserInfo().then((info) => {
        // Not over a newer answer (ATT prompt) stored while a slow first read ran.
        if (this.cachedAdvertiserInfo === cachedBefore) this.cachedAdvertiserInfo = info;
      }));

      debugLog('Platform integrations initialized', {
        appleSearchAds: appleSearchAdsIntegration.isAvailable(),
        playInstallReferrer: playInstallReferrerIntegration.isAvailable(),
      });

      if (stopped()) return;

      // SDK initialized successfully - set state before tracking install event
      this.state.initialized = true;

      // Not earlier: it removes the stored last session after reporting it, and until here an
      // event is only in memory. An app killed in between would lose that session's end.
      await this.autoEventsManager?.initialize();
      if (stopped()) return;

      // Flush any events that were queued before init completed (e.g. screen tracking)
      if (this.preInitQueue.length > 0) {
        debugLog(`Flushing ${this.preInitQueue.length} pre-init event(s)`);
        // One at a time from the queue itself, so that a reset() meanwhile finds the rest.
        while (this.preInitQueue.length > 0 && !stopped()) {
          const { eventName, eventData, moment } = this.preInitQueue.shift()!;
          await this.trackAt(eventName, eventData, moment);
        }
      }

      // iOS: attempt deferred web-to-app attribution via IP matching, before app_install so
      // the recovered click-ids ride on it. Android: the Play Store referrer covers this via
      // playInstallReferrerIntegration.
      //
      // Gated on the lookup not having been ANSWERED yet, not on isInstall(): the
      // first-launch flag is spent by the launch that observed the install whether or not
      // the request ever reached the server, so an offline cold start — the ordinary state
      // right after a store install — permanently forfeited the only web→app bridge.
      // shouldAttemptDeferredLookup() bounds the retries by the server's match window and
      // an attempt cap.
      await this.runDeferredLookupIfEligible();
      if (stopped()) return;

      // Check for app install (after SDK is marked as initialized)
      if (attributionManager.isExistingUserFirstLaunch()) {
        // Not an install: an existing user's first launch of a build with the SDK (1.8.0).
        // Its own event, so no install rule, count or export picks it up; it carries no
        // click ids or install attribution (an old install's click is not this launch's).
        await this.track('$sdk_first_launch_existing', {
          platform: this.platformName(),
          sdk_version: SDK_VERSION,
          ...this.variantFields(),
          first_sdk_launch_time: new Date().toISOString(),
          ...(attributionManager.getInstallClassification() ?? {}),
        });
        await attributionManager.markInstallTracked();
      } else if (attributionManager.isInstall()) {
        const installData = await attributionManager.trackInstall();
        const missing = LATE_INSTALL_ANSWERS.filter((answer) => answer.pending());
        await this.track('app_install', {
          platform: this.platformName(),
          sdk_version: SDK_VERSION,
          ...this.variantFields(),
          // createEventPayload adds the ad: the stored one, or Google Play's instead.
          ...withoutAd(installData),
          ...(attributionManager.getInstallClassification() ?? {}),
        });
        for (const { owedKey } of this.followUpsDropped ? [] : missing) await this.u.Storage.setItem(this.u.STORAGE_KEYS[owedKey], true);
        // commit the first-launch marker only AFTER app_install is durably enqueued —
        // a crash before this re-fires app_install next launch instead of losing it.
        await attributionManager.markInstallTracked();
      }

      // The one retry of a lookup that timed out in the first hour (unless the option is
      // false): after app_install and not awaited, so initialize() never waits for it.
      this.startOwedTimeoutRetry();

      void this.loadFollowUps(stopped);

      // Loud, once: on iOS without the native pods every SKAN / IDFA / Apple Search Ads
      // call is a silent no-op. Expo Go can't load them; a dev build with pod install can.
      if (
        Platform.OS === 'ios' &&
        !this.build.nativeModulesMissingWarned &&
        (!isNativeModuleAvailable() || !SKAdNetworkBridge.isAvailable())
      ) {
        this.build.nativeModulesMissingWarned = true;
        console.warn('[Datalyr] Native modules not linked — SKAdNetwork, IDFA and Apple Search Ads are disabled. Expo Go does not support them; use a development build and re-run pod install.');
      }

      await this.resendAttStatusIfIdWithheld();

      // Handlers registered before initialize() finished get their first push now (ids
      // and any deferred web attribution are in place).
      this.notifyProviderAttributeHandlers();

      debugLog('Datalyr SDK initialized successfully', {
        workspaceId: this.state.config.workspaceId,
        visitorId: this.state.visitorId,
        anonymousId: this.state.anonymousId,
        sessionId: this.state.sessionId,
      });

    } catch (error) {
      errorLog('Failed to initialize Datalyr SDK:', error as Error);
      throw error;
    } finally {
      // Always clear the in-flight flag. `state.initialized` alone gates repeats; leaving
      // `initializing` true on the SUCCESS path (the old bug) permanently bricked the SDK
      // after a destroy()→initialize() cycle. On failure this also re-allows a retry.
      if (!stopped()) this.initializing = false;
    }
  }

  /**
   * Track a custom event
   */
  async track(eventName: string, eventData?: EventData): Promise<void> {
    await this.trackAt(eventName, eventData);
  }

  /**
   * track(), for an event that belongs to an earlier session and time (session_end). True once
   * the event is stored in the queue.
   */
  private async trackAt(eventName: string, eventData?: EventData, moment?: EventMoment, note?: LookupNote): Promise<boolean> {
    try {
      if (!this.state.initialized) {
        // Queue events that arrive before init completes instead of dropping them
        if (this.preInitQueue.length < DatalyrSDKCore.PRE_INIT_QUEUE_MAX) {
          debugLog(`Queuing pre-init event: ${eventName}`);
          // With the time it happened: start-up can take seconds.
          this.preInitQueue.push({ eventName, eventData, moment: moment ?? { timestamp: Date.now() } });
        } else {
          errorLog('Pre-init event queue full, dropping event:', eventName as unknown as Error);
        }
        return false;
      }

      // normalize (spaces → underscores) then validate against the fleet charset, so the
      // rest of this method uses one canonical name and bare/Expo behave identically.
      const name = this.u.normalizeEventName(eventName);
      if (!this.u.validateEventName(name)) {
        errorLog(`Invalid event name: ${eventName}`);
        return false;
      }

      if (eventData && typeof eventData === 'object' && !Array.isArray(eventData)) {
        eventData = serialisable(eventData, `Event '${name}'`);
      }
      if (!this.u.validateEventData(eventData)) {
        errorLog('Invalid event data provided');
        return false;
      }

      if (eventData) {
        const bytes = utf8ByteLength(JSON.stringify(eventData));
        if (bytes > MAX_EVENT_DATA_BYTES) {
          errorLog(`Dropping event '${name}': eventData is ${bytes} bytes (max ${MAX_EVENT_DATA_BYTES}); the server would reject it with 413`);
          return false;
        }
      }

      debugLog(`Tracking event: ${name}`, eventData);

      // Update session activity counters (refreshes lastActivity so session_end duration
      // and the idle-window timeout track real usage). Skip the SDK's own session lifecycle
      // events so `events` counts real activity, not the session_start/end bookkeeping.
      // Before anything is waited for: a reset() right after this call ends the session.
      const sessionOver = this.autoEventsManager?.isOver() === true;
      if (name !== 'session_start' && name !== 'session_end') void this.autoEventsManager?.onEvent(name);

      const payload = await this.createEventPayload(name, eventData, moment);
      // Added last, so that no log line shows it.
      const hasNote = !!note && !!payload.eventData && !ipNoteLimit.isUsed() &&
        note.isCurrent() && payload.anonymousId === note.anonymousId;
      if (hasNote) payload.eventData![IP_NOTE_FIELD] = note!.text;
      const saved = await this.eventQueue.enqueue(payload);
      if (saved && hasNote) await ipNoteLimit.markUsed();

      // refresh the STORAGE session-activity time on real event activity (throttled to
      // 60s), so a session doesn't wrongly expire during a long continuous-foreground stretch —
      // getOrCreateSessionId (init/foreground/reset) was the only writer. Fire-and-forget so the
      // (throttled) AsyncStorage write never blocks the track path.
      // Not when that session is over: the return would then continue it.
      if (!sessionOver) void this.u.touchSession();
      return saved;

    } catch (error) {
      errorLog(`Error tracking event ${eventName}:`, error as Error);
      return false;
    }
  }

  /**
   * Track a screen view
   */
  async screen(screenName: string, properties?: EventData): Promise<void> {
    const screenData: EventData = {
      screen: screenName,
      ...properties,
    };

    // Enrich with session data (pageview count, previous screen) if available.
    // User-provided properties take precedence over enrichment.
    if (this.autoEventsManager) {
      const enrichment = this.autoEventsManager.getScreenViewEnrichment();
      if (enrichment) {
        for (const [key, value] of Object.entries(enrichment)) {
          if (!(key in screenData)) {
            screenData[key] = value;
          }
        }
      }
      // Update session counters (does NOT fire a second event). Not waited for: a reset()
      // meanwhile would give the pageview to the next user.
      void this.autoEventsManager.recordScreenView(screenName);
    }

    await this.track('pageview', screenData);
  }

  /**
   * Identify a user.
   *
   * Pass `{ provisional: true }` when `userId` is the app's own pre-login (guest) id
   * rather than a signed-in account. A provisional id is ignored while a signed-in user
   * is current, every event sent while it is current carries
   * `$provisional_user_id: true`, and the next identify() with a real id replaces it
   * without the account-switch reset (same person, same install).
   */
  async identify(userId: string, properties?: UserProperties, options?: IdentifyOptions): Promise<void> {
    await this.identifyUser(userId, properties, true, options?.provisional === true);
  }

  /**
   * Apply an identity transition. Public identify() treats a different known ID as an
   * account switch; alias() deliberately links two IDs for the same person and opts out.
   */
  private async identifyUser(
    userId: string,
    properties: UserProperties | undefined,
    resetOnAccountSwitch: boolean,
    provisional = false,
  ): Promise<void> {
    try {
      if (!userId || typeof userId !== 'string') {
        errorLog(`Invalid user ID for identify: ${userId}`);
        return;
      }

      // User properties are stored and ride on every later event, so a value that cannot be
      // sent (or a size the server refuses) would stop every one of those events.
      if (properties && (typeof properties !== 'object' || Array.isArray(properties))) {
        errorLog('identify(): properties must be an object; only the user id is used');
        properties = undefined;
      }
      if (properties) {
        properties = serialisable(properties, 'identify()');
        const bytes = jsonBytes(properties);
        if (bytes > MAX_USER_PROPERTIES_BYTES) {
          errorLog(`identify(): properties are ${bytes} bytes (max ${MAX_USER_PROPERTIES_BYTES}); only the user id is used`);
          properties = undefined;
        }
      }

      debugLog('Identifying user:', { userId, properties, provisional });
      const resetsBefore = this.resets;

      // A provisional (pre-login) id never overrides a signed-in account and never
      // triggers the account-switch reset: apps re-send their guest id on every launch.
      if (provisional && await this.hasSignedInUser()) {
        debugLog('Ignoring provisional identify: a signed-in user is current', userId);
        return;
      }
      // Re-check after the await: a real identify() issued meanwhile (not awaited by
      // the app) may have made a signed-in user current.
      if (this.resets !== resetsBefore) return;
      if (provisional && this.state.currentUserId && !this.currentUserProvisional) {
        debugLog('Ignoring provisional identify: a signed-in user is current', userId);
        return;
      }

      // Treat an account switch as an implicit logout. This prevents a shared
      // device anonymous/visitor node from being linked to two people when an
      // app forgets to call reset() between accounts.
      // Not from a provisional id: provisional -> real and provisional -> provisional are
      // the same person on the same install, so there is nothing to reset.
      // A provisional identify never resets.
      let reset: Promise<void> | undefined;
      if (
        resetOnAccountSwitch &&
        !provisional &&
        this.state.currentUserId &&
        this.state.currentUserId !== userId &&
        !this.currentUserProvisional
      ) {
        // The provider push for this switch happens once, at the end of identify(). Waited
        // for below: the switch itself is immediate, and so is the new user.
        reset = this.resetUser(false);
      }
      const resets = this.resets;

      // Update current user ID
      this.state.currentUserId = userId;
      this.currentUserProvisional = provisional;

      // Merge user properties
      const merged = { ...this.state.userProperties, ...properties };
      if (properties && jsonBytes(merged) > MAX_USER_PROPERTIES_BYTES) {
        errorLog(`identify(): the user's properties would be over ${MAX_USER_PROPERTIES_BYTES} bytes together; only the latest are kept`);
        this.state.userProperties = { ...properties };
      } else {
        this.state.userProperties = merged;
      }

      // $identify belongs to this user and these ids, also when a reset() follows at once.
      const identity = this.identity();
      const moment = identity.anonymousId
        ? { sessionId: this.state.sessionId, timestamp: Date.now(), identity }
        : undefined; // not loaded yet: it waits with the other events
      await reset;

      // Redundant-identify suppression: identify() is host-app-driven and apps
      // commonly call it every launch/screen. Re-emitting $identify and re-running
      // the web-attribution lookup for an UNCHANGED identity teaches the server
      // nothing. The identity hash includes the visitor id
      // so a rotation (reset/new install) always re-emits and links are never lost.
      // HASH the identity — never persist the raw identity.
      // The value is only ever compared for equality, so a non-cryptographic digest is
      // sufficient — and `identify()` is synchronous here, so an async WebCrypto-style
      // digest is not an option.
      const identityHash = this.stableEmailHash(
        `${identity.visitorId}|${userId}|${
          properties ? Object.keys(properties).sort().map((k) => `${k}=${asText((properties as Record<string, unknown>)[k])}`).join('&') : ''
        }${
          // Provisional ids hash differently (appended only for them, so a real user's
          // hash is unchanged across the upgrade and does not re-emit).
          provisional ? '|provisional' : ''
        }`,
      );
      let isRedundantIdentify = false;
      await this.inIdentityOrder(async () => {
        if (this.resets !== resets) return; // not stored any more: this user has left
        await this.persistUserData();
        isRedundantIdentify = await this.u.Storage.getItem(this.u.STORAGE_KEYS.LAST_IDENTITY_HASH) === identityHash;
        if (!isRedundantIdentify) await this.u.Storage.setItem(this.u.STORAGE_KEYS.LAST_IDENTITY_HASH, identityHash);
      });
      if (this.resets !== resets && !moment) return;

      // normalize identity trait keys (camelCase → snake_case) and hoist email/phone to
      // the event root, so server-side advanced matching (which keys on first_name/last_name/
      // phone) finds them. Mirrors the iOS identify() key set. Raw props are still spread (so
      // custom traits survive); the normalized snake keys are hoisted last and win.
      const props = (properties || {}) as Record<string, any>;
      const email = typeof props.email === 'string' ? props.email : undefined;
      const phone = typeof props.phone === 'string' ? props.phone
        : (typeof props.phoneNumber === 'string' ? props.phoneNumber : undefined);
      const firstName = typeof props.first_name === 'string' ? props.first_name
        : (typeof props.firstName === 'string' ? props.firstName : undefined);
      const lastName = typeof props.last_name === 'string' ? props.last_name
        : (typeof props.lastName === 'string' ? props.lastName : undefined);

      // Track $identify event for identity resolution
      if (isRedundantIdentify) {
        debugLog('Skipping redundant identify (unchanged identity):', userId);
      } else {
        const identifyData: EventData = {
          userId,
          ...(identity.anonymousId ? { anonymous_id: identity.anonymousId } : {}),
          ...props,
          ...(email ? { email } : {}),
          ...(phone ? { phone } : {}),
          ...(firstName ? { first_name: firstName } : {}),
          ...(lastName ? { last_name: lastName } : {}),
        };
        // The marker is SDK-owned (createEventPayload); a caller-passed one is dropped.
        delete identifyData[PROVISIONAL_MARKER];
        // A $identify buffered before initialize() is materialized at replay, when a
        // later real identify may have replaced this provisional user: remember that
        // the SDK marked this payload.
        if (provisional) this.provisionalIdentifyPayloads.add(identifyData);
        await this.trackAt('$identify', identifyData, moment);
      }

      // Fetch and merge web attribution if email is provided.
      //
      // runs on EVERY identify — redundant or not — and must stay OUTSIDE
      // the suppression branch above. 1.7.15 returned early on a redundant
      // identify, putting this out of reach: fetchAndMergeWebAttribution marks an
      // email hash checked ONLY after a definitive 200 (see the
      // WEB_ATTRIBUTION_CHECKED_KEY write), precisely so a transient 5xx/abort
      // retries on the next identify — and that next identify was suppressed. One
      // transient failure lost web→app attribution for the LIFETIME of the install.
      //
      // Unconditional is cheap and correct: the lookup is idempotent on its own
      // terms, and after a 200 the `checked` list short-circuits it before any
      // network I/O. The waste 1.7.15 removed (the request) stays removed.
      let webAttributionMerged = false;
      if (this.state.config.enableWebToAppAttribution !== false && this.resets === resets) {
        const email = properties?.email || (typeof userId === 'string' && userId.includes('@') ? userId : null);
        if (email) {
          webAttributionMerged = await this.fetchAndMergeWebAttribution(email);
        }
      }

      // One provider push per identify, after the web-attribution merge: when the
      // account-switch reset ran, when $identify was sent, or when attribution merged.
      if (reset || !isRedundantIdentify || webAttributionMerged) {
        this.notifyProviderAttributeHandlers();
      }
      // removed a dead "Advanced Matching" block here that destructured
      // email/phone/name/dob/gender/city into locals and then discarded them (nothing
      // was forwarded). The identify traits already ship to the backend via the
      // $identify event above; the pixel-side advanced matching is handled server-side.
    } catch (error) {
      errorLog('Error identifying user:', error as Error);
    }
  }

  /**
   * Fetch web attribution data for user and merge into mobile session
   * Called automatically during identify() if email is provided
   */
  /** Stable (cross-launch) non-crypto hash (FNV-1a) so we store no raw email. */
  private stableEmailHash(email: string): string {
    let h = 0x811c9dc5;
    const s = email.toLowerCase();
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(16);
  }

  private async fetchAndMergeWebAttribution(email: string): Promise<boolean> {
    let merged = false;
    const resets = this.resets;
    try {
      // Web→app attribution is a one-time, install-time fact — resolve it AT MOST
      // ONCE per email per install. Apps call identify(email) every session; without
      // this, each one re-fires /attribution/lookup. Skip if we've already definitively
      // resolved/checked this email.
      const emailHash = this.stableEmailHash(email);
      const checked = (await this.u.Storage.getItem<string[]>(WEB_ATTRIBUTION_CHECKED_KEY)) || [];
      if (checked.includes(emailHash)) {
        debugLog('Web attribution already checked this install for this email; skipping lookup');
        return false;
      }

      debugLog('Fetching web attribution for email:', email);

      // bound the request — a stalled connection would otherwise hang this
      // promise indefinitely (identify(email) runs every session), leaking timers/sockets.
      // Mirrors the deferred-lookup 10s guard. On abort/timeout the catch leaves `checked`
      // unset, so the next identify(email) retries.
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);

      // Call API endpoint to get web attribution
      let response: Response;
      try {
        response = await fetch('https://api.datalyr.com/attribution/lookup', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Datalyr-API-Key': this.state.config.apiKey!,
          },
          body: JSON.stringify({ email }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }

      if (!response.ok) {
        debugLog('Failed to fetch web attribution:', response.status);
        return false; // transient/non-200 — don't mark checked, retry on next identify
      }

      // Parse the body BEFORE marking checked — a body read/parse failure (dropped
      // connection mid-body, truncated/HTML 200) would otherwise permanently suppress this
      // once-per-install lookup. On parse failure the catch logs and leaves checked unset,
      // so the next identify(email) retries.
      const result = await withTimeLimit<{ found: boolean; attribution?: any }>(
        response.json(), LOOKUP_BODY_LIMIT_MS, 'Reading the web attribution answer');
      if (this.resets !== resets) return false; // about a user who has left

      // Definitive 200 answer (found or not) — record it so repeated identify(email)
      // calls don't re-run this immutable, install-time lookup. (Capped to bound
      // growth from rare account switches.)
      await this.u.Storage.setItem(WEB_ATTRIBUTION_CHECKED_KEY, [...checked, emailHash].slice(-20));
      if (this.resets !== resets) return false;

      if (!result.found || !result.attribution) {
        debugLog('No web attribution found for user');
        return false;
      }

      const webAttribution = result.attribution;
      debugLog('Web attribution found:', {
        visitor_id: webAttribution.visitor_id,
        has_fbclid: !!webAttribution.fbclid,
        has_gclid: !!webAttribution.gclid,
        utm_source: webAttribution.utm_source,
      });

      // Never record an identity-only result as a web match: a real browser
      // visitor with NO click found is an identity, not a touch. The server's
      // public route now returns found:false for these, but guard here too.
      // Same for a result whose visitor_id is OUR OWN
      // current visitor: that is this SDK's prior events reflected back.
      if (webAttribution.identity_only === true) {
        debugLog('Web attribution is identity-only — skipping bridge event');
        return false;
      }
      if (webAttribution.visitor_id && webAttribution.visitor_id === this.state.anonymousId) {
        debugLog('Web attribution visitor is our own visitor id — skipping bridge event');
        return false;
      }

      // Merge BEFORE tracking (matches the IP/deferred path). This makes
      // $web_attribution_matched self-consistent — see createEventPayload, which spreads
      // attributionData FIRST so the explicit web-recovered fields below win over any
      // pre-existing device attribution. (Old order tracked before merging, so a device
      // with its own deep-link attribution corrupted the match event.)
      await attributionManager.mergeWebAttribution(webAttribution);
      if (this.resets !== resets) return false;
      merged = true;

      // Emit the canonical web→app bridge event. The email/identify path and the
      // IP/deferred path BOTH fire `$web_attribution_matched`, distinguished only
      // by `match_method` — so server bridges (Meta CAPI recovery, lyr) and match
      // dashboards see one event name. (Historically this path fired a separate
      // `$web_attribution_merged` that no server reader consumed, so email-only
      // matches silently never bridged webhook conversions.)
      await this.track('$web_attribution_matched', {
        web_visitor_id: webAttribution.visitor_id,
        web_user_id: webAttribution.user_id,
        fbclid: webAttribution.fbclid,
        gclid: webAttribution.gclid,
        ttclid: webAttribution.ttclid,
        gbraid: webAttribution.gbraid,
        wbraid: webAttribution.wbraid,
        // twclid / li_fat_id / sclid / aleid (+ alart), only when present (see presentWebMatchIds).
        ...presentWebMatchIds(webAttribution),
        // Emit `_fbp`/`_fbc` (Meta's cookie names, the ones the server reads) as well as the
        // bare keys.
        fbp: webAttribution.fbp,
        fbc: webAttribution.fbc,
        _fbp: webAttribution.fbp,
        _fbc: webAttribution.fbc,
        utm_source: webAttribution.utm_source,
        utm_medium: webAttribution.utm_medium,
        utm_campaign: webAttribution.utm_campaign,
        utm_content: webAttribution.utm_content,
        utm_term: webAttribution.utm_term,
        web_timestamp: webAttribution.timestamp,
        match_method: 'email',
      });

      debugLog('Successfully merged web attribution into mobile session');

    } catch (error) {
      errorLog('Error fetching web attribution:', error as Error);
      // Non-blocking - continue even if attribution fetch fails
    }
    return merged;
  }

  /**
   * Fetch deferred web attribution via IP-based matching, recovering attribution data
   * (fbclid, utm_*, etc.) from a prelander web visit. Called automatically during
   * initialize() while the lookup is still eligible (see
   * AttributionManager.shouldAttemptDeferredLookup).
   *
   * Every exit path either marks the lookup resolved (the server answered) or leaves it
   * eligible for a later try (nothing reached the server / nothing usable came back): when
   * the network returns or the app comes forward (askDeferredLookupAgain), or on a later launch.
   *
   * A reset() while the request is in the air: when a signed-in user left, the outcome is sent
   * once as theirs and nothing is merged; otherwise it is the current user's.
   */
  private async fetchDeferredWebAttribution(isTimeoutRetry: boolean = false, isAskedAgain: boolean = false): Promise<void> {
    let asker: DatalyrSDKCore['deferredLookupAsker'] = null;
    // For an event about this lookup: undefined for the current user's.
    const askersMoment = (): EventMoment | undefined => {
      if (!asker?.left) return undefined;
      const { sessionId, identity, attribution } = asker;
      return { sessionId, identity, attribution, timestamp: Date.now() };
    };
    // The one timeout retry marks every outcome it reports.
    const report = (matched: boolean, reason: string, extra: Record<string, any> = {}, note?: LookupNote) =>
      this.trackAttributionMatchOutcome(matched, reason, isTimeoutRetry ? { ...extra, timeout_retry: true } : extra, askersMoment(), note);
    this.deferredLookupFailed = false;
    if (!this.state.config?.apiKey) {
      // Not an answer from the server — a later launch with a configured key retries.
      errorLog('API key not available for deferred attribution fetch — web→app match skipped');
      return;
    }

    debugLog('Fetching deferred web attribution via IP matching...');

    // The server matches iOS installs only with ATT authorized when the workspace asks
    // for that, so send the status as it is now: read from the native module, not the
    // launch-time cache (the prompt may have been answered since). Omitted off iOS.
    await this.refreshAdvertiserInfo();
    const attStatus = Platform.OS === 'ios' ? attStatusFrom(this.cachedAdvertiserInfo) : undefined;
    this.deferredLookupAwaitingAtt = false;

    // Without the native module (Expo Go, missing pods) the status is unknown and can
    // never read as authorized. Once the server has declined such a lookup for ATT, stop
    // asking while that is still the case; the flag clears when the module is present.
    if (Platform.OS === 'ios') {
      if (attStatus === undefined) {
        if (await this.u.Storage.getItem<boolean>(this.u.STORAGE_KEYS.DEFERRED_LOOKUP_NEEDS_ATT_STATUS)) {
          debugLog('Deferred lookup skipped: needs ATT authorization, and the ATT status is unavailable');
          return;
        }
      } else {
        await this.u.Storage.removeItem(this.u.STORAGE_KEYS.DEFERRED_LOOKUP_NEEDS_ATT_STATUS);
      }
    }

    // Fetched before the request so a device-info failure surfaces here, not as a
    // half-built body. getDeviceInfo() is cached after first resolution.
    const deviceSignals = await this.u.getDeviceInfo().catch(() => ({
      osVersion: undefined, model: undefined, locale: undefined, timezone: undefined,
    } as any));

    // Without a connection the request cannot leave the phone: no attempt is spent, and it is
    // sent when the network returns. "Not reachable" is a guess (see initializeNetworkMonitoring),
    // so that does not count as offline.
    if (!networkStatusManager.getState().isConnected) {
      debugLog('Deferred attribution lookup not sent: the phone is offline');
      this.deferredLookupFailed = true;
      if (!this.offlineLookupReported) {
        this.offlineLookupReported = true;
        await report(false, 'request_failed', { error_class: 'network', elapsed_ms: 0 });
      }
      return;
    }

    // Spend the attempt before the request goes out: a request that never returns (app
    // killed mid-flight, hung connection) must still count against the bound.
    // The one timeout retry belongs to the same attempt and spends nothing.
    const sentBefore = await attributionManager.recordDeferredLookupSent();
    if (!isTimeoutRetry) await attributionManager.recordDeferredLookupAttempt();
    const installTime = installTimeString(attributionManager.installTimeMsValue());

    // A reset() while this was prepared may have closed the lookup: an earlier request may have
    // reached the server for the user who left, so it is not sent for the next one.
    let resets: number;
    do {
      ({ resets } = this);
      if (!(await attributionManager.isDeferredLookupOpen())) return;
    } while (this.resets !== resets);

    // Read together, right before the request: a reset() from here on finds it in the air.
    asker = {
      sessionId: this.state.sessionId,
      identity: this.identity(),
      attribution: attributionManager.getAttributionData(),
      left: false,
    };
    const { anonymousId } = this.state;
    const run = this.startRun;
    const isCurrent = () => this.resets === resets && this.startRun === run;
    this.deferredLookupAsker = asker;
    this.deferredLookupSentAt = Date.now();
    const sent = await sendDeferredLookup('https://api.datalyr.com/attribution/deferred-lookup', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Datalyr-API-Key': this.state.config.apiKey,
      },
      // Device signals — the exact values the click-side fp_* capture
      // approximates from the redirect request's headers. This is what opens the
      // server's tier-2 matcher (device-signal-corroborated store clicks up to 7
      // days old); without it the server only runs the short exact-IP window.
      body: JSON.stringify({
        platform: Platform.OS,
        os_version: deviceOsVersion(deviceSignals.osVersion),
        device_model: deviceModelName(deviceSignals.model),
        language: deviceSignals.locale,
        timezone: deviceSignals.timezone,
        // The install's own id: the server records a click claim as owned by this
        // device, so a retry from the same install is recognised as its own instead of
        // being refused as a second install on the same IP.
        ...(anonymousId ? { anonymous_id: anonymousId } : {}),
        ...(attStatus !== undefined ? { att_status: attStatus } : {}),
        // The install's first SDK launch (ISO 8601 UTC, ms), on the first lookup and on
        // every retry, so a late lookup can be judged against the install moment.
        ...(installTime ? { install_time: installTime } : {}),
      }),
    });

    if (!sent.ok) {
      // Transport-level failure (offline, captive portal, timeout) — the ordinary state
      // right after a store install. Nothing was answered, so the lookup stays eligible: it is
      // asked again in this launch (askDeferredLookupAgain) or a later one.
      errorLog('Deferred attribution lookup got no answer; retrying later', sent.error as Error);
      this.deferredLookupFailed = true;
      // Still reported: a workspace whose misses are overwhelmingly `request_failed` has a
      // connectivity problem, not an attribution problem, and those need different fixes.
      // error_class (timeout / network) and elapsed_ms tell the two apart.
      // Unless deferredLookupTimeoutRetry is false, a first-hour timeout is asked once more,
      // after app_install, in the background. Not one that was itself asked again.
      if (
        !isTimeoutRetry &&
        !isAskedAgain &&
        this.state.config.deferredLookupTimeoutRetry !== false &&
        shouldRetryAfterTimeout(sent.failure.error_class, attributionManager.installAgeMinutes())
      ) {
        this.owesTimeoutRetry = true;
      }
      await report(false, 'request_failed', { ...sent.failure });
      return;
    }
    const response = sent.response;

    if (!response.ok) {
      // 5xx/408/429 are transient, so stay eligible. Anything else is definitive for this
      // install — a disabled route (410), a rejected key (401) or a malformed request will
      // not start working inside the server's match window.
      const retryable = response.status >= 500 || response.status === 408 || response.status === 429;
      this.deferredLookupFailed = retryable;
      if (!retryable) {
        await attributionManager.markDeferredLookupResolved();
      }
      errorLog(
        `Deferred attribution lookup failed with status ${response.status}` +
        (retryable ? '; retrying later' : ' — not retryable, no further attempts'),
      );
      await report(false, 'request_failed', { ...httpFailure(response.status, sent.elapsedMs) });
      return;
    }

    let result: { found: boolean; attribution?: any; reason?: string; window_minutes?: number; [key: string]: any };
    try {
      // Parse BEFORE marking resolved (same ordering as the email path): a truncated body
      // or an HTML error page served as 200 is not an answer, and must not burn the
      // install's one shot at the bridge.
      // Bounded: app_install waits for this lookup.
      result = await withTimeLimit(response.json(), LOOKUP_BODY_LIMIT_MS, 'Reading the install lookup answer');
    } catch (error) {
      errorLog('Deferred attribution lookup returned an unparseable body; retrying later', error as Error);
      this.deferredLookupFailed = true;
      await report(false, 'request_failed', {
        error_class: error instanceof TimeLimitError ? 'timeout' : 'decode',
        elapsed_ms: Date.now() - sent.startedAt,
      });
      return;
    }

    // The event about a miss. When the answer asks for the IPv4 note, it is sent from the
    // background once the note is there or its time is over; nobody waits for that.
    const reportMiss = async (reason: string, extra?: Record<string, any>): Promise<void> => {
      const ask = ipNoteAsk(result);
      if (!ask || !asker || !isCurrent() || !canRequestIpNote(anonymousId)) return report(false, reason, extra);
      const waiting = asker;
      this.ipNoteAskers.add(waiting);
      this.ipNoteTask = requestIpNote(ask, anonymousId)
        .then((text) => report(false, reason, extra, text ? { text, anonymousId, isCurrent } : undefined))
        .finally(() => this.ipNoteAskers.delete(waiting));
    };

    // `att_not_authorized` is not an answer about the match: the workspace matches iOS
    // installs only with ATT authorized, and it is not. Give the attempt back, stay
    // eligible, and re-run when ATT is granted (updateTrackingAuthorization or the next
    // foreground). Reported once per launch so a relaunch loop can't flood the event.
    if (result.found === false && result.reason === ATT_NOT_AUTHORIZED_REASON) {
      // The timeout retry spent no attempt, so it has none to give back.
      if (!isTimeoutRetry) await attributionManager.refundDeferredLookupAttempt();
      await attributionManager.reopenDeclinedDeferredLookup(sentBefore);
      this.deferredLookupAwaitingAtt = true;
      if (attStatus === undefined) {
        await this.u.Storage.setItem(this.u.STORAGE_KEYS.DEFERRED_LOOKUP_NEEDS_ATT_STATUS, true);
      }
      debugLog('Deferred lookup needs ATT authorization — retrying after it is granted');
      if (!this.attNotAuthorizedReported) {
        this.attNotAuthorizedReported = true;
        await reportMiss(ATT_NOT_AUTHORIZED_REASON);
      }
      return;
    }

    // Any other parsed 200 is the server's definitive answer, matched or not — with ONE
    // exception: `no_candidates` inside the first hour after install may just be
    // ingest lag (click → queue → analytics store takes seconds to minutes), so it
    // stays eligible for one more launch. Every other reason is terminal — a genuine
    // "no web touch for this IP" must not re-ask forever — and the attempt cap
    // bounds the retry either way.
    const missReason = result.found === false ? (result.reason || 'no_candidates') : null;
    const installAge = attributionManager.installAgeMinutes();
    const freshNoCandidates = missReason === 'no_candidates' && installAge !== null && installAge < 60;
    // Same guard as the email path: identity-only results and results pointing at our own
    // visitor id are not web touches — do not merge and do not fire the bridge event.
    const found = result.found ? result.attribution : undefined;
    const notATouch = !found ? null
      : found.identity_only === true ? 'identity_only'
        : found.visitor_id && [anonymousId, this.state.anonymousId].includes(found.visitor_id) ? 'self_match' : null;
    // A match is marked below, once its event is stored: marked first, an app killed in
    // between would lose the match for good.
    if (!freshNoCandidates && (!found || notATouch)) {
      await attributionManager.markDeferredLookupResolved();
    }

    try {
      if (!result.found || !result.attribution) {
        // A MISS is a measurement, not a non-event. This used to be a debug log and
        // nothing else, so the only installs producing an event were the ones that
        // MATCHED — which makes the match rate (matched / attempted) uncomputable from
        // event data, and a matcher whose threshold nobody can observe is a matcher
        // nobody can tune. The server's `reason` separates no_candidates /
        // no_web_traffic / request_failed / not_enabled: four very different problems
        // that all looked identical from here.
        debugLog('No deferred web attribution found for this IP');
        await reportMiss(result.reason || 'no_candidates', { match_window_minutes: result.window_minutes });
        return;
      }

      const webAttribution = result.attribution;
      debugLog('Deferred web attribution found:', {
        visitor_id: webAttribution.visitor_id,
        has_fbclid: !!webAttribution.fbclid,
        has_gclid: !!webAttribution.gclid,
        utm_source: webAttribution.utm_source,
      });

      if (notATouch) {
        debugLog(`Deferred web attribution is not a web touch (${notATouch}) — skipping bridge event`);
        await report(false, notATouch);
        return;
      }

      // Merge web attribution into current session, and build the event with it in the same
      // step: a reset() comes before both or after both.
      const moment = askersMoment();
      const merged = moment ? undefined : attributionManager.mergeWebAttribution(webAttribution);

      // Track match event for analytics
      // The same id every time this lookup matches, so the server keeps one: when the app is
      // closed before the answer is marked below, or the event was sent but could not be stored,
      // a later launch asks and matches again.
      const matchId = (event: string) => (anonymousId ? { event_id: `${event}_${anonymousId}` } : {});
      const stored = this.trackAt('$web_attribution_matched', {
        ...matchId('web_match'),
        web_visitor_id: webAttribution.visitor_id,
        web_user_id: webAttribution.user_id,
        fbclid: webAttribution.fbclid,
        gclid: webAttribution.gclid,
        ttclid: webAttribution.ttclid,
        gbraid: webAttribution.gbraid,
        wbraid: webAttribution.wbraid,
        // twclid / li_fat_id / sclid / aleid (+ alart), only when present (see presentWebMatchIds).
        ...presentWebMatchIds(webAttribution),
        // Emit `_fbp`/`_fbc` (Meta's cookie names, the ones the server reads) as well as the
        // bare keys.
        fbp: webAttribution.fbp,
        fbc: webAttribution.fbc,
        _fbp: webAttribution.fbp,
        _fbc: webAttribution.fbc,
        utm_source: webAttribution.utm_source,
        utm_medium: webAttribution.utm_medium,
        utm_campaign: webAttribution.utm_campaign,
        utm_content: webAttribution.utm_content,
        utm_term: webAttribution.utm_term,
        // Ad ENTITY ids — the rename-proof join key back to synced spend. The UTMs above
        // carry the same entities by NAME, for display.
        campaign_id: webAttribution.campaign_id,
        adset_id: webAttribution.adset_id,
        ad_id: webAttribution.ad_id,
        placement: webAttribution.placement,
        site_source_name: webAttribution.site_source_name,
        web_timestamp: webAttribution.timestamp,
        match_method: 'ip',
      }, moment);
      await merged;
      if (await stored) {
        await attributionManager.markDeferredLookupResolved();
      } else {
        errorLog('The web match could not be stored; the lookup stays open for a later launch');
      }

      // Paired with the miss branches above: together these make
      // matched / (matched + missed) computable per workspace and per day.
      await report(true, 'matched', {
        ...matchId('match_outcome'),
        match_candidates: webAttribution.match_candidates,
        match_score: webAttribution.match_score,
        match_confidence: webAttribution.match_confidence,
        match_window_minutes: webAttribution.match_window_minutes,
      });

      debugLog('Deferred web attribution handled');

    } catch (error) {
      // The server already answered, so this is a local merge/track failure, not a reason
      // to re-ask. Non-blocking — the email-based path still runs on identify().
      errorLog('Error merging deferred web attribution:', error as Error);
    }
  }

  /**
   * Starts the background retry owed by a first-hour timeout (deferredLookupTimeoutRetry
   * not false), if any. It joins a lookup already in flight, then runs only while the lookup is
   * still unanswered. Not awaited by initialize(). Returns the task, or null.
   */
  private startOwedTimeoutRetry(): Promise<void> | null {
    if (!this.owesTimeoutRetry) return null;
    this.owesTimeoutRetry = false;
    if (Platform.OS !== 'ios') return null;
    const task = (async () => {
      try {
        if (this.deferredLookupInFlight) await this.deferredLookupInFlight;
        if (!(await attributionManager.isDeferredLookupOpen())) return;
        const run = this.fetchDeferredWebAttribution(true).finally(() => {
          if (this.deferredLookupInFlight === run) this.deferredLookupInFlight = null;
        });
        this.deferredLookupInFlight = run;
        await run;
      } catch (error) {
        errorLog('Deferred attribution timeout retry failed:', error as Error);
      }
    })();
    this.timeoutRetryTask = task;
    return task;
  }

  /**
   * Run the deferred lookup if it is still eligible (iOS only; inside the match window,
   * not answered, attempts left). Only one runs at a time: a call while one is in flight
   * joins it instead of issuing a second request.
   */
  private runDeferredLookupIfEligible(isAskedAgain: boolean = false): Promise<void> {
    if (Platform.OS !== 'ios') return Promise.resolve();
    if (this.deferredLookupInFlight) return this.deferredLookupInFlight;
    const run = (async () => {
      try {
        if (isAskedAgain && !(await attributionManager.mayAskDeferredLookupAgain())) return;
        if (await attributionManager.shouldAttemptDeferredLookup()) {
          await this.fetchDeferredWebAttribution(false, isAskedAgain);
        }
      } catch (error) {
        errorLog('Deferred attribution lookup failed:', error as Error);
      } finally {
        this.deferredLookupInFlight = null;
      }
    })();
    this.deferredLookupInFlight = run;
    return run;
  }

  /**
   * The network returned or the app came forward: ask the lookup again if the last one of this
   * launch got no usable answer (offline, a timeout, a 5xx, an unreadable body). Not after an
   * answer: a fresh `no_candidates` waits for the next launch, `att_not_authorized` for a grant.
   * Within an hour of the install, 30 s apart, and only while an attempt stays free for a later
   * launch.
   */
  private async askDeferredLookupAgain(networkReturned: boolean): Promise<void> {
    if (Platform.OS !== 'ios') return;
    try {
      while (this.deferredLookupInFlight) await this.deferredLookupInFlight;
      if (!this.deferredLookupFailed || !this.state.initialized) return;
      const age = attributionManager.installAgeMinutes();
      if (age === null || age >= ASK_AGAIN_MAX_INSTALL_AGE_MINUTES) return;
      const sinceLast = Date.now() - this.deferredLookupSentAt;
      if (sinceLast >= 0 && sinceLast < ASK_AGAIN_SPACING_MS) {
        // The app comes forward again by itself; a network that is back does not return again.
        if (networkReturned && !this.askAgainTimer) {
          this.askAgainTimer = setTimeout(() => {
            this.askAgainTimer = null;
            void this.askDeferredLookupAgain(true);
          }, ASK_AGAIN_SPACING_MS - sinceLast);
        }
        return;
      }
      await this.runDeferredLookupIfEligible(true);
    } catch (error) {
      errorLog('Asking the deferred attribution lookup again failed:', error as Error);
    }
  }

  /** Which follow-up events this launch or an earlier one still owes; sends what it can. */
  private async loadFollowUps(stopped: () => boolean): Promise<void> {
    for (const { event, owedKey } of LATE_INSTALL_ANSWERS) {
      const owed = await this.u.Storage.getItem<boolean>(this.u.STORAGE_KEYS[owedKey]);
      await this.followUpsChecked;
      if (stopped() || this.followUpsDropped) return;
      if (owed === true) this.followUpsOwed.add(event);
    }
    await this.sendOwedFollowUps();
  }

  /**
   * Send each install answer that came after app_install once, as its own event.
   * createEventPayload adds the answer's fields.
   */
  private async sendOwedFollowUps(): Promise<void> {
    if (!this.state.initialized) return;
    for (const { event, owedKey, answered, worthSending, install } of LATE_INSTALL_ANSWERS) {
      if (!answered() || !this.followUpsOwed.delete(event)) continue;
      const properties = {
        // Fixed, so that one sent but not stored counts once when a later launch repeats it.
        event_id: `${event.slice(1)}_${this.state.anonymousId}${install()}`,
        ...(attributionManager.getInstallClassification() ?? {}),
      };
      if (!worthSending() || await this.trackAt(event, properties)) {
        await this.u.Storage.removeItem(this.u.STORAGE_KEYS[owedKey]);
      }
    }
  }

  /** reset(): install answers, sent or still owed, belong to the signed-in user who leaves, if any. */
  private async dropInstallAnswersOf(leaving: Identity): Promise<void> {
    let signedIn = !!leaving.userId && !leaving.provisional;
    if (!leaving.userId) {
      // Early in a launch the stored user may not be loaded yet.
      const [userId, provisional] = await Promise.all([
        this.u.Storage.getItem<string>(this.u.STORAGE_KEYS.USER_ID),
        this.u.Storage.getItem<string>(this.u.STORAGE_KEYS.USER_ID_PROVISIONAL),
      ]);
      signedIn = !!userId && !isProvisionalFlagFor(provisional, userId);
    }
    if (!signedIn) return;
    this.followUpsDropped = true;
    this.followUpsOwed.clear();
    await Promise.all([
      playInstallReferrerIntegration.retire(),
      ...LATE_INSTALL_ANSWERS.map(({ owedKey }) => this.u.Storage.removeItem(this.u.STORAGE_KEYS[owedKey])),
    ]);
  }

  /**
   * After a fresh ATT status read: if ATT is now authorized and this launch's lookup was
   * declined for lack of it (att_not_authorized), run the lookup again (subject to the
   * usual eligibility). Only after such a decline: any other open state (an ingest-lag
   * no_candidates, a failed request) keeps its own retry on a later launch. A lookup
   * already in flight may have been sent before the grant, so it finishes first.
   */
  private async rerunDeferredLookupIfAttGranted(): Promise<void> {
    if (Platform.OS !== 'ios' || !this.state.initialized) return;
    if (attStatusFrom(this.cachedAdvertiserInfo) !== 3) return;
    if (this.deferredLookupInFlight) {
      await this.deferredLookupInFlight;
    }
    if (!this.deferredLookupAwaitingAtt) return;
    await this.runDeferredLookupIfEligible();
    // Already off the launch path: a timeout here is retried straight away.
    await this.startOwedTimeoutRetry();
  }

  /**
   * The ATT status right now, from the native module (a cheap read), for the send-time
   * host choice. Also refreshes the cache, so events built next carry the current IDFA.
   * Undefined when the module is unavailable or the read fails: never authorized.
   */
  private async liveTrackingStatus(): Promise<number | undefined> {
    const info = await withTimeLimit(AdvertiserInfoBridge.getAdvertiserInfo(), NATIVE_CALL_LIMIT_MS, 'Reading the tracking status');
    if (info) this.cachedAdvertiserInfo = info;
    const status = attStatusFrom(info);
    if (status === 3 && !this.idWithheldNoted && (await TrackingStartBridge.statusAtProcessStart()) !== 3) {
      // Allowed during this launch: the IDFA is withheld until the next one (see routeFor).
      // The stored value is the re-send's fixed event id, made once per grant.
      this.idWithheldNoted = true;
      const key = this.u.STORAGE_KEYS.ATT_ID_WITHHELD;
      if (!(await this.u.Storage.getItem<string>(key))) {
        await this.u.Storage.setItem(key, `att_resend_${this.u.generateUUID()}`);
      }
    }
    return status;
  }

  private idWithheldNoted = false;

  /**
   * The previous launch allowed tracking mid-session, so its events reached the server
   * without the IDFA. If tracking was authorized when this process started, send
   * `$att_status` once: it carries the IDFA (to the tracking host) for the same device ids.
   */
  private async resendAttStatusIfIdWithheld(): Promise<void> {
    if (Platform.OS !== 'ios') return;
    const key = this.u.STORAGE_KEYS.ATT_ID_WITHHELD;
    try {
      const grantId = await this.u.Storage.getItem<string>(key);
      if (!grantId) return;
      const now = attStatusFrom(this.cachedAdvertiserInfo);
      if (now === 3 && (await TrackingStartBridge.statusAtProcessStart()) === 3) {
        // The flag is removed only after the event is queued (so it cannot be lost), and the
        // event id is fixed per grant: if the app is killed in between, the next launch sends
        // it again with the SAME id, which the server de-duplicates.
        const eventId = typeof grantId === 'string' ? grantId : undefined;
        await this.track('$att_status', { authorized: true, status: 3, status_name: ATT_STATUS_NAMES[3], att_status: 3, resent: true, ...(eventId ? { event_id: eventId } : {}) });
        await this.u.Storage.removeItem(key);
      } else if (now !== undefined && now !== 3) {
        await this.u.Storage.removeItem(key); // no longer allowed: nothing to send
      }
    } catch (error) {
      errorLog('Failed to re-send the ATT status:', error as Error);
    }
  }

  /** Re-read IDFA/IDFV/ATT status from the native module into the cache. */
  private async refreshAdvertiserInfo(): Promise<void> {
    try {
      this.cachedAdvertiserInfo = await withTimeLimit(AdvertiserInfoBridge.getAdvertiserInfo(), NATIVE_CALL_LIMIT_MS, 'Reading the advertising id');
    } catch (error) {
      errorLog('Failed to refresh advertiser info:', error as Error);
    }
  }

  /**
   * Emit the outcome of one deferred web→app match attempt, matched or not.
   *
   * `$attribution_match` is deliberately separate from `$web_attribution_matched`:
   * the latter is the BRIDGE event downstream readers consume to thread web attribution
   * onto mobile conversions, so it must keep firing only when there IS a
   * real match to thread. This one is pure telemetry — it fires on every definitive
   * attempt, which is what turns "we matched 40 installs" into "we matched 40 of 300,
   * and 180 of the misses were no_candidates".
   */
  private async trackAttributionMatchOutcome(
    matched: boolean,
    reason: string,
    extra: Record<string, any> = {},
    moment?: EventMoment,
    note?: LookupNote,
  ): Promise<void> {
    try {
      const data: Record<string, any> = {
        provider: 'mmp',
        match_method: 'ip',
        matched,
        reason,
      };
      for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined && v !== null) data[k] = v;
      }
      if (moment || note) await this.trackAt('$attribution_match', data, moment, note);
      else await this.track('$attribution_match', data);
    } catch (error) {
      // Telemetry must never be able to break the bridge it is measuring.
      errorLog('Failed to record attribution match outcome:', error as Error);
    }
  }

  /**
   * Alias a user (connect anonymous user to known user)
   */
  async alias(newUserId: string, previousId?: string): Promise<void> {
    try {
      if (!newUserId || typeof newUserId !== 'string') {
        errorLog(`Invalid user ID for alias: ${newUserId}`);
        return;
      }

      // A provisional (pre-login) id is not an account to alias from: the server
      // treats any `$alias` as an unconditional merge, while the guest→account
      // join must go through its guards. Signing in from a guest is a
      // plain identify (same install, no reset, no `$alias`).
      if (!previousId && this.state.currentUserId && this.currentUserProvisional) {
        await this.identify(newUserId);
        return;
      }

      const aliasData = {
        newUserId,
        // The server reads `userId` and `previousId`; `newUserId` alone links nothing.
        userId: newUserId,
        previousId: previousId || this.state.currentUserId || this.state.anonymousId,
        visitorId: this.state.visitorId,
        anonymousId: this.state.anonymousId,  // Include for identity resolution
      };

      debugLog('Aliasing user:', aliasData);

      // The event name must be '$alias': the server ignores 'alias'.
      const { resets } = this;
      await this.track('$alias', aliasData);
      if (this.resets !== resets) return; // logged out meanwhile

      // An explicit alias is a same-person identity merge, not an account switch. Preserve
      // this visitor's attribution graph while adopting the canonical user ID.
      await this.identifyUser(newUserId, undefined, false);

    } catch (error) {
      errorLog('Error aliasing user:', error as Error);
    }
  }

  /**
   * Reset user data (logout)
   */
  async reset(): Promise<void> {
    await this.resetUser(true);
  }

  /** reset(); `notifyProviders: false` when the caller (identify) pushes once itself. */
  private async resetUser(notifyProviders: boolean): Promise<void> {
    try {
      debugLog('Resetting user data');

      // Everything changes at once, in memory, before anything is waited for: an event before
      // reset() is the leaving user's, and whatever the app does next is the next user's,
      // whether or not it awaits reset(). Storage follows, in order.
      this.resets++;
      const leaving = this.identity();
      const { sessionId } = this.state;

      // An install lookup still in the air was asked by the user who leaves.
      // So was an earlier one whose event has yet to be sent.
      if (leaving.userId && !leaving.provisional) {
        for (const asker of [this.deferredLookupAsker, ...this.ipNoteAskers]) if (asker) asker.left = true;
      }
      const lookupClosed = attributionManager.closeDeferredLookupIfSent();

      // Events that wait for the end of a slow start stay the leaving user's. Before the ids
      // are loaded they cannot be told apart, so they are dropped.
      this.preInitQueue = leaving.anonymousId
        ? this.preInitQueue.map((event) => ({
            ...event,
            moment: { sessionId, timestamp: Date.now(), ...event.moment, identity: event.moment?.identity ?? leaving },
          }))
        : [];

      // Their session ends as theirs; first, so that its end still carries their attribution.
      const session = this.autoEventsManager?.replaceSession(leaving);
      const followUpsChecked = this.followUpsChecked = this.dropInstallAnswersOf(leaving);

      this.state.currentUserId = undefined;
      this.currentUserProvisional = false;
      this.state.userProperties = {};
      // The ids too: shared ones would make both users one person, and give the next user's
      // events the history and ad clicks of this one.
      this.state.anonymousId = `anon_${this.u.generateUUID()}`;
      this.state.visitorId = this.u.generateUUID();
      this.state.sessionId = this.u.generateSessionId();
      const cleared = this.clearAttribution();
      const early = !this.idsLoaded;
      if (early) this.idsFromReset = true;

      await this.inIdentityOrder(async () => {
        await this.u.Storage.removeItem(this.u.STORAGE_KEYS.USER_ID);
        await this.u.Storage.removeItem(this.u.STORAGE_KEYS.USER_PROPERTIES);
        await this.u.Storage.removeItem(this.u.STORAGE_KEYS.USER_ID_PROVISIONAL);
        // The next identify() must send $identify, also for the same user: the ids are new.
        await this.u.Storage.removeItem(this.u.STORAGE_KEYS.LAST_IDENTITY_HASH);
        // It keeps identify(email) from asking twice for the attribution just cleared.
        await this.u.Storage.removeItem(WEB_ATTRIBUTION_CHECKED_KEY);
        await cleared;
        await lookupClosed;
        await followUpsChecked;
        // initialize() stores the ids when it has not loaded any yet, and may just have
        // loaded the attribution again.
        if (early) await this.clearAttribution();
        else await this.storeIds();
      });
      await session;

      // a new user identity starts a fresh SKAN conversion-value window — clear
      // the persisted high-water/window-lock so the previous user's higher value doesn't
      // suppress all of the next user's conversion updates.
      await SKAdNetworkBridge.resetConversionState();

      debugLog('User data reset completed');

      // The anonymous id (datalyr_id) just rotated: re-push it to RevenueCat / Superwall.
      if (notifyProviders) this.notifyProviderAttributeHandlers();

    } catch (error) {
      errorLog('Error resetting user data:', error as Error);
    }
  }

  /**
   * Flush queued events immediately
   */
  async flush(): Promise<void> {
    try {
      debugLog('Flushing events...');
      await this.eventQueue.flush();
    } catch (error) {
      errorLog('Error flushing events:', error as Error);
    }
  }

  /**
   * Get the persistent anonymous ID
   */
  getAnonymousId(): string {
    return this.state.anonymousId;
  }

  /**
   * A UUID string the app can pass as the App Store `appAccountToken` purchase option, so
   * a later App Store server notification for that purchase can be tied back to this
   * install. It is the UUID inside this install's anonymous id (`anon_<UUID>`), so it
   * maps back to the id every event already carries without a lookup table. It changes
   * when `reset()` rotates the anonymous id. null before `initialize()` or when the
   * anonymous id is not in the `anon_<UUID>` form. The SDK makes no purchase call.
   */
  appAccountToken(): string | null {
    return appAccountTokenFromAnonymousId(this.state?.anonymousId);
  }

  /**
   * Get detailed attribution data (includes journey tracking data)
   */
  getAttributionData(): AttributionData & Record<string, any> {
    const attribution = attributionManager.getAttributionData();
    const journeyData = journeyManager.getAttributionData();

    // Merge attribution with journey data
    return {
      ...attribution,
      ...journeyData,
    };
  }

  /**
   * Get journey tracking summary
   */
  getJourneySummary() {
    return journeyManager.getJourneySummary();
  }

  /**
   * Get full customer journey (all touchpoints)
   */
  getJourney() {
    return journeyManager.getJourney();
  }

  /**
   * Set custom attribution data (for testing or manual attribution)
   */
  async setAttributionData(data: Partial<AttributionData>): Promise<void> {
    await attributionManager.setAttributionData(data);
  }

  /**
   * Get current session information from auto-events
   */
  getCurrentSession() {
    return this.autoEventsManager?.getCurrentSession() || null;
  }

  /**
   * Force end current session
   */
  async endSession(): Promise<void> {
    if (this.autoEventsManager) {
      await this.autoEventsManager.forceEndSession();
    }
  }

  /**
   * Track app update manually
   */
  async trackAppUpdate(previousVersion: string, currentVersion: string): Promise<void> {
    await this.track('app_update', {
      previous_version: previousVersion,
      current_version: currentVersion,
    });
  }

  /**
   * Update auto-events configuration
   */
  updateAutoEventsConfig(config: Partial<AutoEventConfig>): void {
    if (this.autoEventsManager) {
      this.autoEventsManager.updateConfig(config);
    }
  }

  // MARK: - SKAdNetwork Enhanced Methods

  /**
   * Track event with automatic SKAdNetwork conversion value encoding
   * Uses SKAN 4.0 on iOS 16.1+ with coarse values and lock window support
   */
  async trackWithSKAdNetwork(
    event: string,
    properties?: EventData
  ): Promise<void> {
    // Existing tracking (keep exactly as-is)
    await this.track(event, properties);

    // Automatic SKAdNetwork encoding with SKAN 4.0 support
    if (!this.build.conversionEncoder) {
      if (!this.build.skadTemplateMissingWarned) {
        this.build.skadTemplateMissingWarned = true;
        console.warn("[Datalyr] skadTemplate not set — SKAdNetwork conversion values are disabled. Set config.skadTemplate ('ecommerce' | 'gaming' | 'subscription')");
      }
      return;
    }

    // Use SKAN 4.0 encoding (includes coarse value and lock window)
    const result = this.build.conversionEncoder.encodeWithSKAN4(event, properties);

    if (result.fineValue > 0 || result.priority > 0) {
      // Use SKAN 4.0 method (automatically falls back to SKAN 3.0 on older iOS)
      const success = await SKAdNetworkBridge.updatePostbackConversionValue(result);

      if (this.build.debugEnabled) {
        debugLog(`SKAN: event=${event}, fine=${result.fineValue}, coarse=${result.coarseValue}, lock=${result.lockWindow}, success=${success}`, properties);
      }
    } else if (this.build.debugEnabled) {
      debugLog(`No conversion value generated for event: ${event}`);
    }
  }

  /**
   * Track purchase with automatic revenue encoding and platform forwarding
   */
  async trackPurchase(
    value: number,
    currency = 'USD',
    productId?: string
  ): Promise<void> {
    // Shared builder: value+revenue both emitted so a rule's value_path='value'
    // never yields $0; product_id + canonical content_id alias for cross-build parity.
    await this.trackWithSKAdNetwork('purchase', purchaseProperties(value, currency, productId));
  }

  /**
   * Track subscription with automatic revenue encoding and platform forwarding
   */
  async trackSubscription(
    value: number,
    currency = 'USD',
    plan?: string
  ): Promise<void> {
    // Emit BOTH `value` and `revenue` — the conversion-rule/CAPI postback value extractor
    // resolves a configured value_path (commonly `value`), while SKAN/value_usd read either;
    // sending only `revenue` risked a $0 value on rules wired to `value`. Matches the other
    // commerce helpers (trackAddToCart/etc.), which already use `value`.
    const properties: Record<string, any> = { value, revenue: value, currency };
    if (plan) properties.plan = plan;

    await this.trackWithSKAdNetwork('subscribe', properties);
  }

  // MARK: - Standard E-commerce Events

  /**
   * Track add to cart event
   */
  async trackAddToCart(
    value: number,
    currency?: string,
    productId?: string,
    productName?: string
  ): Promise<void> {
    // shared builder emits content_id/content_name (canonical) + product_id/product_name
    // (legacy alias) so bare + Expo produce one shape.
    await this.trackWithSKAdNetwork('add_to_cart', addToCartProperties(value, this.commerceCurrency(currency) as string, productId, productName));
  }

  /**
   * Track view content/product event
   */
  async trackViewContent(
    contentId?: string,
    contentName?: string,
    contentType = 'product',
    value?: number,
    currency?: string
  ): Promise<void> {
    await this.track('view_content', viewContentProperties(contentId, contentName, contentType, value, currency));
  }

  /**
   * Track initiate checkout event
   */
  async trackInitiateCheckout(
    value: number,
    currency?: string,
    numItems?: number,
    productIds?: string[]
  ): Promise<void> {
    // emits content_ids (canonical) + product_ids (legacy alias).
    await this.trackWithSKAdNetwork('initiate_checkout', initiateCheckoutProperties(value, this.commerceCurrency(currency), numItems, productIds));
  }

  /**
   * Track complete registration event
   */
  async trackCompleteRegistration(method?: string): Promise<void> {
    // emits registration_method (canonical, Meta standard) + method (legacy alias).
    await this.trackWithSKAdNetwork('complete_registration', completeRegistrationProperties(method));
  }

  /**
   * Track search event
   */
  async trackSearch(query: string, resultIds?: string[]): Promise<void> {
    // emits search_string/content_ids (canonical) + query/result_ids (legacy alias).
    await this.track('search', searchProperties(query, resultIds));
  }

  /**
   * Track lead/contact form submission
   */
  async trackLead(value?: number, currency?: string): Promise<void> {
    await this.trackWithSKAdNetwork('lead', leadProperties(value, currency));
  }

  /**
   * Track add payment info event
   */
  async trackAddPaymentInfo(success = true): Promise<void> {
    await this.track('add_payment_info', { success });
  }

  // MARK: - Platform Integration Methods

  /**
   * Get deferred attribution data from platform SDKs
   * @deprecated Always returns null. Deferred web attribution is applied automatically at
   * install; read it with getAttributionData().
   */
  getDeferredAttributionData(): DeferredDeepLinkResult | null {
    return null;
  }

  /**
   * Get platform integration status
   */
  getPlatformIntegrationStatus(): { appleSearchAds: boolean; playInstallReferrer: boolean } {
    return {
      appleSearchAds: appleSearchAdsIntegration.isAvailable(),
      playInstallReferrer: playInstallReferrerIntegration.isAvailable(),
    };
  }

  /**
   * Get Apple Search Ads attribution data
   * Returns attribution if user installed via Apple Search Ads, null otherwise
   */
  getAppleSearchAdsAttribution(): AppleSearchAdsAttribution | null {
    return appleSearchAdsIntegration.getAttributionData();
  }

  /**
   * Get Google Play Install Referrer attribution data (Android only)
   * Returns referrer data if available, null otherwise
   */
  getPlayInstallReferrer(): Record<string, any> | null {
    const data = playInstallReferrerIntegration.getReferrerData();
    return data ? playInstallReferrerIntegration.getAttributionData() : null;
  }

  // MARK: - Third-Party Integration Methods

  /**
   * Bind a provider-side user id to this install.
   *
   * Call this with EXACTLY the id you hand the provider — e.g.
   * `bindProviderIdentity('revenuecat', await Purchases.getAppUserID())` or
   * `bindProviderIdentity('superwall', appUserId)` — right after configuring
   * that SDK. It emits a deterministic identity edge (install ↔
   * ext:<namespace>), so provider webhooks resolve to this person through
   * the backend registry WITHOUT depending on the datalyr_id attribute
   * forwarding, and the backend gains a real eligible/complete coverage
   * denominator for the handoff. Safe to call on every launch — the
   * backend edge write is idempotent.
   */
  async bindProviderIdentity(namespace: string, providerUserId: string): Promise<void> {
    try {
      const ns = String(namespace || '').trim().toLowerCase();
      const id = String(providerUserId || '').trim();
      if (!ns || !id) {
        errorLog(`bindProviderIdentity requires a namespace and a provider user id (got '${namespace}', '${providerUserId}')`);
        return;
      }
      if (!KNOWN_EXTERNAL_NAMESPACES.includes(ns) && !this.build.unknownNamespaceWarned.has(ns)) {
        this.build.unknownNamespaceWarned.add(ns);
        console.warn(`[Datalyr] bindProviderIdentity('${ns}'): unknown provider namespace — no Datalyr webhook joins on it, so this binding will not attribute webhook revenue. Known namespaces: ${KNOWN_EXTERNAL_NAMESPACES.join(', ')}. The event is still sent.`);
      }
      await this.track('$provider_identity_bound', {
        external_ids: { [ns]: id },
        provider_namespace: ns,
      });
      this.notifyProviderAttributeHandlers();
    } catch (error) {
      errorLog('Error binding provider identity:', error as Error);
    }
  }

  /**
   * Keep RevenueCat's attributes in sync with DATALYR. The handler receives
   * getRevenueCatAttributes() once initialize() has finished and again, once per
   * operation, after: every reset(); an identify() that sent $identify, ran the
   * account-switch reset, or merged web attribution; bindProviderIdentity(). Calls run
   * on a microtask after the operation completes. Registering again replaces the
   * previous handler. Handler errors are caught and logged.
   *
   * ```ts
   * Datalyr.syncRevenueCatAttributes((attrs) => Purchases.setAttributes(attrs));
   * ```
   *
   * Login order: `Purchases.logIn(id)` FIRST, then `Datalyr.identify(id)`. identify()
   * pushes; called first, the push lands on the previous RevenueCat user.
   *
   * Logout order: `Purchases.logOut()` FIRST, then `Datalyr.reset()`. reset() pushes
   * the new `datalyr_id`; called the other way round it lands on the logged-out
   * RevenueCat user. (logOut() throws for an anonymous user: catch it.)
   *
   * @returns a function that unregisters this handler.
   */
  syncRevenueCatAttributes(handler: ProviderAttributesHandler): () => void {
    return this.registerProviderAttributeHandler('revenuecat', handler);
  }

  /**
   * Keep Superwall's user attributes in sync with DATALYR. Same contract as
   * syncRevenueCatAttributes(), with getSuperwallAttributes().
   *
   * ```ts
   * Datalyr.syncSuperwallAttributes((attrs) => Superwall.shared.setUserAttributes(attrs));
   * ```
   *
   * Login order: `Superwall.shared.identify({ userId: id })` FIRST, then `Datalyr.identify(id)`.
   *
   * Logout order: `Superwall.shared.reset()` FIRST, then `Datalyr.reset()`.
   * Superwall's reset wipes the user attributes; Datalyr.reset() then pushes the new
   * `datalyr_id`. The other way round the new id is wiped or lands on the
   * logged-out user.
   *
   * @returns a function that unregisters this handler.
   */
  syncSuperwallAttributes(handler: ProviderAttributesHandler): () => void {
    return this.registerProviderAttributeHandler('superwall', handler);
  }

  private registerProviderAttributeHandler(
    provider: 'revenuecat' | 'superwall',
    handler: ProviderAttributesHandler,
  ): () => void {
    if (typeof handler !== 'function') {
      errorLog(`sync${provider === 'revenuecat' ? 'RevenueCat' : 'Superwall'}Attributes requires a function`);
      return () => undefined;
    }
    const token = {};
    this.providerAttributeHandlers[provider] = { handler, token };
    // Before initialize() finishes there is no datalyr_id yet: initialize() pushes.
    this.scheduleProviderAttributePush(provider);
    return () => {
      if (this.providerAttributeHandlers[provider]?.token === token) {
        this.providerAttributeHandlers[provider] = undefined;
      }
    };
  }

  /** Push current attributes to every registered provider handler (post-init only). */
  private notifyProviderAttributeHandlers(): void {
    this.scheduleProviderAttributePush('revenuecat');
    this.scheduleProviderAttributePush('superwall');
  }

  /**
   * Call one provider handler on a microtask, after the operation that triggered it has
   * finished (so a handler that calls back into DATALYR never runs mid-reset), with the
   * attributes as they are then. Pushes requested in the same tick coalesce. Never
   * awaited: a slow native call in the app's handler must not stall the SDK. Errors are
   * logged, never thrown.
   */
  private scheduleProviderAttributePush(provider: 'revenuecat' | 'superwall'): void {
    if (!this.providerAttributeHandlers[provider] || this.providerAttributePushScheduled[provider]) return;
    this.providerAttributePushScheduled[provider] = true;
    Promise.resolve().then(() => {
      this.providerAttributePushScheduled[provider] = false;
      const registration = this.providerAttributeHandlers[provider];
      if (!registration || !this.state.initialized) return;
      try {
        const attributes = provider === 'revenuecat'
          ? this.getRevenueCatAttributes()
          : this.getSuperwallAttributes();
        const result = registration.handler(attributes);
        if (result && typeof (result as Promise<void>).then === 'function') {
          (result as Promise<void>).then(undefined, (error: unknown) => {
            errorLog(`${provider} attribute handler failed:`, error as Error);
          });
        }
      } catch (error) {
        errorLog(`${provider} attribute handler failed:`, error as Error);
      }
    });
  }

  /**
   * Whether a signed-in (non-provisional) user is current. Before initialize() has
   * restored the persisted user, read it from storage, so a provisional identify made
   * during startup cannot replace a signed-in user from the previous launch.
   */
  private async hasSignedInUser(): Promise<boolean> {
    if (this.state.currentUserId) return !this.currentUserProvisional;
    if (this.state.initialized || this.resets !== this.resetsBeforeStart) return false;
    const [persistedUserId, persistedFlag] = await Promise.all([
      this.u.Storage.getItem<string>(this.u.STORAGE_KEYS.USER_ID),
      this.u.Storage.getItem<string>(this.u.STORAGE_KEYS.USER_ID_PROVISIONAL),
    ]);
    return !!persistedUserId && !isProvisionalFlagFor(persistedFlag, persistedUserId);
  }

  /**
   * Get attribution data formatted for Superwall's setUserAttributes()
   * Returns a flat Record<string, string> with only non-empty values
   */
  getSuperwallAttributes(): Record<string, string> {
    const attribution = attributionManager.getAttributionData();
    const advertiser = this.cachedAdvertiserInfo;
    const attrs: Record<string, string> = {};

    const set = (key: string, value: any) => {
      if (value != null && String(value) !== '') attrs[key] = String(value);
    };

    set('datalyr_id', this.state.anonymousId); // the wire/visitor_id id, NOT visitorId (never sent)
    set('media_source', attribution.utm_source);
    set('campaign', attribution.utm_campaign);
    set('adgroup', attribution.adset_id || attribution.utm_content);
    set('ad', attribution.ad_id);
    set('keyword', attribution.keyword);
    set('network', attribution.network);
    set('utm_source', attribution.utm_source);
    set('utm_medium', attribution.utm_medium);
    set('utm_campaign', attribution.utm_campaign);
    set('utm_term', attribution.utm_term);
    set('utm_content', attribution.utm_content);
    set('lyr', attribution.lyr);
    // Raw ad ENTITY ids. `campaign`/`adgroup`/`ad` above are the provider's
    // conventional keys and carry NAMES when no id is known; these are the ids
    // themselves, so a Superwall audience filter can target by ad without
    // breaking the moment a buyer renames the campaign.
    set('campaign_id', attribution.campaign_id);
    set('adset_id', attribution.adset_id);
    set('ad_id', attribution.ad_id);
    set('placement', attribution.placement);
    set('site_source_name', attribution.site_source_name);
    set('fbclid', attribution.fbclid);
    set('gclid', attribution.gclid);
    set('ttclid', attribution.ttclid);
    set('idfa', advertiser?.idfa);
    set('gaid', advertiser?.gaid);
    if (advertiser?.att_status != null) {
      const statusMap: Record<number, string> = { 0: 'notDetermined', 1: 'restricted', 2: 'denied', 3: 'authorized' };
      set('att_status', statusMap[advertiser.att_status] || String(advertiser.att_status));
    }

    return attrs;
  }

  /**
   * Get attribution data formatted for RevenueCat's Purchases.setAttributes()
   * Returns a flat Record<string, string> with $-prefixed reserved keys
   */
  getRevenueCatAttributes(): Record<string, string> {
    const attribution = attributionManager.getAttributionData();
    const advertiser = this.cachedAdvertiserInfo;
    const attrs: Record<string, string> = {};

    const set = (key: string, value: any) => {
      if (value != null && String(value) !== '') attrs[key] = String(value);
    };

    // Datalyr visitor id — CUSTOM key, deliberately un-prefixed: RevenueCat
    // reserves the `$` namespace for its own attribute vocabulary and strips
    // unknown `$` keys, so the old `$datalyrId` never reached the webhook and
    // killed the deterministic visitor-id match. The server reads `datalyr_id`
    // (webhooks/platforms/revenuecat.js).
    set('datalyr_id', this.state.anonymousId); // the wire/visitor_id id, NOT visitorId (never sent)

    // Reserved attributes ($ prefix)
    set('$mediaSource', attribution.utm_source);
    set('$campaign', attribution.utm_campaign);
    set('$adGroup', attribution.adset_id);
    set('$ad', attribution.ad_id);
    set('$keyword', attribution.keyword);
    set('$idfa', advertiser?.idfa);
    set('$gpsAdId', advertiser?.gaid);
    if (advertiser?.att_status != null) {
      const statusMap: Record<number, string> = { 0: 'notDetermined', 1: 'restricted', 2: 'denied', 3: 'authorized' };
      set('$attConsentStatus', statusMap[advertiser.att_status] || String(advertiser.att_status));
    }

    // Custom attributes
    set('utm_source', attribution.utm_source);
    set('utm_medium', attribution.utm_medium);
    set('utm_campaign', attribution.utm_campaign);
    set('utm_term', attribution.utm_term);
    set('utm_content', attribution.utm_content);
    set('lyr', attribution.lyr);
    set('fbclid', attribution.fbclid);
    set('gclid', attribution.gclid);
    set('ttclid', attribution.ttclid);
    set('wbraid', attribution.wbraid);
    set('gbraid', attribution.gbraid);
    set('network', attribution.network);
    set('creative_id', attribution.creative_id);
    // Raw ad ENTITY ids alongside RevenueCat's reserved $adGroup/$ad above,
    // which carry only the ad-set/ad level. campaign_id in particular has no
    // reserved equivalent ($campaign is the NAME), so without this a
    // RevenueCat-sourced conversion could never join spend by campaign id.
    set('campaign_id', attribution.campaign_id);
    set('adset_id', attribution.adset_id);
    set('ad_id', attribution.ad_id);
    set('placement', attribution.placement);
    set('site_source_name', attribution.site_source_name);

    return attrs;
  }

  /**
   * Update tracking authorization status
   * Call this AFTER the user responds to the ATT permission dialog
   */
  async updateTrackingAuthorization(enabled: boolean): Promise<void> {
    if (!this.state.initialized) {
      errorLog('SDK not initialized. Call initialize() first.');
      return;
    }

    // Refresh cached advertiser info after ATT status change
    await this.refreshAdvertiserInfo();

    // Report the native status (0 notDetermined, 1 restricted, 2 denied, 3 authorized),
    // not a yes/no folded to 3/2: "restricted" and "not yet asked" are different answers
    // from "denied". The argument only stands in when the native module is unavailable,
    // and on Android (no ATT; the native value there is the Limit Ad Tracking proxy).
    const nativeStatus = Platform.OS === 'ios' ? attStatusFrom(this.cachedAdvertiserInfo) : undefined;
    const status = nativeStatus ?? (enabled ? 3 : 2);
    await this.track('$att_status', {
      authorized: status === 3,
      status,
      status_name: ATT_STATUS_NAMES[status],
      att_status: status, // key the Meta/Snapchat postback mappers read
    });

    debugLog(`ATT status updated: ${ATT_STATUS_NAMES[status]}`);

    // A grant re-opens the deferred lookup the server declined without it. Not awaited:
    // the caller is usually mid-onboarding and must not wait on a network round trip.
    void this.rerunDeferredLookupIfAttGranted();
  }

  /**
   * Get conversion value for testing (doesn't send to Apple)
   */
  getConversionValue(event: string, properties?: Record<string, any>): number | null {
    return this.build.conversionEncoder?.encode(event, properties) || null;
  }

  // MARK: - Private Methods

  /** Reads and writes of the stored user and ids, one after the other. */
  private inIdentityOrder<T>(change: () => Promise<T>): Promise<T> {
    const run = this.identityStorage.then(change);
    this.identityStorage = run.catch(() => undefined);
    return run;
  }

  private async clearAttribution(): Promise<void> {
    // The install marker stays: without it the next launch would count as an install.
    await Promise.all([attributionManager.clearAttributionForReset(), journeyManager.clearJourney()]);
  }

  /** The current user, for an event tracked now. */
  private identity(): Identity {
    return {
      anonymousId: this.state.anonymousId,
      visitorId: this.state.visitorId,
      userId: this.state.currentUserId,
      provisional: this.currentUserProvisional,
      userProperties: this.state.userProperties,
    };
  }

  /**
   * Create an event payload with all required data
   */
  private async createEventPayload(eventName: string, eventData?: EventData, moment?: EventMoment): Promise<EventPayload> {
    const timestamp = moment?.timestamp ?? Date.now();
    // Read before the first wait: a reset() or identify() right after this event is not its own.
    const identity = moment?.identity ?? this.identity();
    const sessionId = moment?.sessionId ?? this.state.sessionId;
    const attributionData = moment?.attribution ?? attributionManager.getAttributionData();
    const isInstallEvent = PLAY_REFERRER_EVENTS.includes(eventName);
    const playAnswer = eventName === '$sdk_first_launch_existing' ? {}
      : isInstallEvent ? playInstallReferrerIntegration.getInstallAttributionData()
        : playInstallReferrerIntegration.getAttributionData();
    const deviceInfo = await this.u.getDeviceInfo();
    const deviceContext = await this.u.createDeviceContext();

    // Get Apple Search Ads attribution if available
    const asaAttribution = appleSearchAdsIntegration.getAttributionData();
    const asaData = asaAttribution?.attribution ? {
      asa_attribution: true,
      asa_campaign_id: asaAttribution.campaignId,
      asa_campaign_name: asaAttribution.campaignName,
      asa_adgroup_id: asaAttribution.adGroupId,
      asa_adgroup_name: asaAttribution.adGroupName,
      asa_keyword_id: asaAttribution.keywordId,
      asa_keyword: asaAttribution.keyword,
      asa_org_id: asaAttribution.orgId,
      asa_org_name: asaAttribution.orgName,
      asa_click_date: asaAttribution.clickDate,
      asa_conversion_type: asaAttribution.conversionType,
      asa_country_or_region: asaAttribution.countryOrRegion,
    } : {};

    // Google Play's answer is one set, never mixed with a stored ad. On the install events it
    // goes before a stored ad when it names one itself; elsewhere it only fills in when no ad
    // is stored (hasStoredAd).
    const playHasAd = playReferrerHasAd(playAnswer);
    const usePlay = (playHasAd && isInstallEvent) || !hasStoredAd(attributionData);
    const playReferrer = usePlay ? playAnswer : {};
    const storedAttribution = usePlay && playHasAd ? withoutAd(attributionData) : attributionData;

    // Use cached advertiser info (IDFA/GAID, ATT status) — cached at init, refreshed on ATT change
    const advertiserInfo = this.cachedAdvertiserInfo;

    // honor a caller-supplied idempotency key. A non-empty string properties.event_id
    // becomes the wire eventId (the source's dedup key — e.g. a Stripe/RevenueCat webhook event
    // id for a client that double-tracks a purchase alongside a server webhook), mirroring the
    // iOS/Node semantics, and is stripped from properties so it isn't duplicated. Else a UUID.
    const callerEventId = (typeof eventData?.event_id === 'string' && eventData.event_id.trim().length > 0)
      ? eventData.event_id
      : undefined;
    let cleanedEventData = eventData;
    if (callerEventId !== undefined && eventData) {
      cleanedEventData = { ...eventData };
      delete (cleanedEventData as Record<string, unknown>).event_id;
    }

    const payload: EventPayload = {
      workspaceId: this.state.config.workspaceId || 'mobile_sdk',
      visitorId: identity.visitorId,
      anonymousId: identity.anonymousId,  // Include persistent anonymous ID
      sessionId,
      eventId: callerEventId ?? this.u.generateUUID(),
      eventName,
      eventData: {
        // Auto-captured mobile data + persisted attribution are spread FIRST so the
        // caller's explicit event properties (`...eventData`, spread LAST) WIN. Previously
        // attribution was spread after eventData, silently clobbering caller-passed fields
        // like track('purchase', { utm_source: 'push' }).
        // Include anonymous_id in event data for attribution
        anonymous_id: identity.anonymousId,
        // Auto-captured mobile data
        platform: this.platformName(),
        os_version: deviceInfo.osVersion,
        device_model: deviceInfo.model,
        app_version: deviceInfo.appVersion,
        app_build: deviceInfo.buildNumber,
        app_name: deviceInfo.bundleId,  // Best available app name
        app_namespace: deviceInfo.bundleId,
        screen_width: deviceInfo.screenWidth,
        screen_height: deviceInfo.screenHeight,
        locale: deviceInfo.locale,
        timezone: deviceInfo.timezone,
        // ISO-3166-1 alpha-2 derived from device locale ('en-US' → 'US'). For
        // users who skip the web lander entirely (no web→app bridge to inherit
        // geo from), this is the only zero-config country signal, used for
        // Meta's `country` match key. Geo recovered from the web still wins
        // on the server.
        country: this.u.deriveCountryFromLocale(deviceInfo.locale) || undefined,
        carrier: deviceInfo.carrier,
        network_type: this.u.getNetworkType(),
        sdk_version: SDK_VERSION,
        schema_version: 1, // versioned-envelope stamp (see web SDK)
        ...this.variantFields(),
        // Advertiser data (IDFA/GAID, ATT status) for server-side postback
        ...(advertiserInfo ? {
          idfa: advertiserInfo.idfa,
          idfv: advertiserInfo.idfv,
          gaid: advertiserInfo.gaid,
          att_status: advertiserInfo.att_status,
          advertiser_tracking_enabled: advertiserInfo.advertiser_tracking_enabled,
        } : {}),
        // Attribution data
        // alart only on app_install / $deep_link with tracking authorized; SDK bookkeeping
        // never (attributionForEvent).
        ...(eventName === '$sdk_first_launch_existing' ? {} : attributionForEvent(eventName, storedAttribution, advertiserInfo?.att_status)),
        // Apple Search Ads attribution (iOS)
        ...(eventName === '$sdk_first_launch_existing' ? {} : asaData),
        // Google Play Install Referrer (Android) — gclid/gbraid/wbraid/utm_*.
        ...playReferrer,
        // Caller-supplied event properties WIN over all auto/attribution fields above.
        // cleanedEventData is eventData minus a consumed event_id (now the wire eventId).
        ...cleanedEventData,
        // Always SDK-stamped (not caller-overridable).
        timestamp,
      },
      deviceContext,
      source: 'mobile_app',
      timestamp: new Date(timestamp).toISOString(),
    };

    // $alias/$identify carry their OWN userId in eventData (the NEW id). alias() fires
    // $alias BEFORE its internal identify(), so state.currentUserId is still the OLD/
    // persisted id here — overwriting eventData.userId with it would link the WRONG user. Only
    // fill userId from currentUserId when the event didn't already provide one.
    if (identity.userId) {
      payload.userId = identity.userId;
      if (payload.eventData && !('userId' in payload.eventData)) {
        payload.eventData.userId = identity.userId;
      }
    }

    // Pre-init alias() snapshots previousId from state.visitorId while it's still '' (the
    // constructor default); the replayed $alias would ship empty previousId and the server
    // link builder requires it truthy (`if (previousId && userId ...)`). Resolve it at
    // payload-creation time (post-init, so visitorId is populated).
    if (eventName === '$alias' && payload.eventData && !payload.eventData.previousId && (identity.userId || identity.anonymousId)) {
      payload.eventData.previousId = identity.userId || identity.anonymousId;
    }

    // Provisional (pre-login) user id: mark every event that carries it, so the server
    // can treat it as a guest id rather than a signed-in account. Matched on the
    // event's own userId, so a $alias naming a different id is not marked.
    // SDK-owned: a caller-set value is removed.
    if (payload.eventData) {
      const markCurrentUser = !!identity.provisional &&
        !!identity.userId &&
        payload.eventData.userId === identity.userId;
      const markedBySdk = !!eventData && this.provisionalIdentifyPayloads.has(eventData);
      if (markCurrentUser || markedBySdk) {
        payload.eventData[PROVISIONAL_MARKER] = true;
      } else {
        delete payload.eventData[PROVISIONAL_MARKER];
      }
    }

    if (identity.userProperties && Object.keys(identity.userProperties).length > 0) {
      payload.userProperties = identity.userProperties;
    }

    // Final tracking gate for app-user ids (AppLovin `alart`) from any source: same cached
    // status that gates the IDFA/GAID. They stay persisted on the device.
    removeAppUserIdsUnlessAuthorized(payload.eventData, advertiserInfo?.att_status);

    return payload;
  }

  /**
   * Load persisted user data
   */
  protected async loadPersistedUserData(): Promise<void> {
    const { resets } = this;
    try {
      const [userId, userProperties, userIdProvisional] = await Promise.all([
        this.u.Storage.getItem<string>(this.u.STORAGE_KEYS.USER_ID),
        this.u.Storage.getItem<UserProperties>(this.u.STORAGE_KEYS.USER_PROPERTIES),
        this.u.Storage.getItem<string>(this.u.STORAGE_KEYS.USER_ID_PROVISIONAL),
      ]);

      if (this.idsFromReset || this.resets !== resets) return; // logged out during start-up

      // Only restore the persisted user when an identify() hasn't ALREADY set one. This
      // load runs concurrently in initialize()'s Promise.all; an app that calls
      // initialize() without awaiting and then identify(B) mid-init would otherwise have
      // the previous launch's persisted user A clobber B (and the replayed $identify(B)
      // would silently become A). Don't overwrite a live identity.
      if (userId && this.state.currentUserId === undefined) {
        this.state.currentUserId = userId;
        // Provisional only if the flag was written for THIS user id (see
        // provisional-identity.ts).
        this.currentUserProvisional = isProvisionalFlagFor(userIdProvisional, userId);
      }

      // Too large ones (stored by a version without the limit) had every event refused.
      const usable = userProperties && jsonBytes(userProperties) <= MAX_EVENT_DATA_BYTES;
      if (usable && Object.keys(this.state.userProperties).length === 0) {
        this.state.userProperties = userProperties;
      }

      debugLog('Loaded persisted user data:', {
        userId: this.state.currentUserId,
        userProperties: this.state.userProperties,
      });

    } catch (error) {
      errorLog('Error loading persisted user data:', error as Error);
    }
  }

  /**
   * Persist user data to storage
   */
  private async persistUserData(): Promise<void> {
    try {
      await Promise.all([
        this.state.currentUserId 
          ? this.u.Storage.setItem(this.u.STORAGE_KEYS.USER_ID, this.state.currentUserId)
          : this.u.Storage.removeItem(this.u.STORAGE_KEYS.USER_ID),
        this.u.Storage.setItem(this.u.STORAGE_KEYS.USER_PROPERTIES, this.state.userProperties),
        this.state.currentUserId && this.currentUserProvisional
          ? this.u.Storage.setItem(this.u.STORAGE_KEYS.USER_ID_PROVISIONAL, provisionalFlagFor(this.state.currentUserId))
          : this.u.Storage.removeItem(this.u.STORAGE_KEYS.USER_ID_PROVISIONAL),
      ]);
    } catch (error) {
      errorLog('Error persisting user data:', error as Error);
    }
  }

  /**
   * Initialize network status monitoring
   * Automatically updates event queue when network status changes
   */
  protected async initializeNetworkMonitoring(): Promise<void> {
    try {
      await networkStatusManager.initialize();

      // Update event queue with current network status
      this.state.isOnline = networkStatusManager.isOnline();
      this.eventQueue.setOnlineStatus(networkStatusManager.getState().isConnected);

      // Subscribe to network changes
      this.networkStatusUnsubscribe = networkStatusManager.subscribe((state) => {
        const isOnline = state.isConnected && (state.isInternetReachable !== false);
        const wasOnline = this.state.isOnline;
        this.state.isOnline = isOnline;
        // Only a missing connection stops sending. "Not reachable" is a guess: the phone asks
        // one test address, which some networks and countries block while DATALYR works. A
        // send that does fail backs off (up to 5 minutes) and keeps its event.
        const wasConnected = this.eventQueue.getStats().isOnline;
        this.eventQueue.setOnlineStatus(state.isConnected);
        if (isOnline && !wasOnline && wasConnected) this.eventQueue.networkRestored();

        // Track network status change event (only if SDK is fully initialized)
        if (this.state.initialized && isOnline !== wasOnline) {
          this.track('$network_status_change', {
            is_online: isOnline,
            network_type: state.type,
            is_internet_reachable: state.isInternetReachable,
          }).catch(() => {
            // Ignore errors for network status events
          });
        }
        if (isOnline && !wasOnline) void this.askDeferredLookupAgain(true);
      });

      debugLog(`Network monitoring initialized, online: ${this.state.isOnline}`);
    } catch (error) {
      errorLog('Error initializing network monitoring (non-blocking):', error as Error);
      // Default to online if monitoring fails
      this.state.isOnline = true;
      this.eventQueue.setOnlineStatus(true);
    }
  }

  /**
   * Set up app state monitoring for lifecycle events (optimized)
   */
  private setupAppStateMonitoring(): void {
    try {
      let current: string;
      // Listen for app state changes (without tracking every change)
      this.appStateSubscription = AppState.addEventListener('change', async (nextAppState) => {
        debugLog('App state changed:', nextAppState);
        current = nextAppState;

        // Only handle meaningful state changes for session management
        if (nextAppState === 'background') {
          // Flush events before going to background
          this.flush();
          // Notify auto-events manager for session handling
          if (this.autoEventsManager) {
            this.autoEventsManager.handleAppBackground();
          }
        } else if (nextAppState === 'active') {
          // AWAIT the session refresh BEFORE notifying auto-events. Running them
          // concurrently (unawaited) raced: on a genuine expiry, session_start could emit with
          // the OLD id while subsequent events carried the NEW one. Awaiting rotates
          // this.state.sessionId first, so session_start + everything after share the new id.
          await this.refreshSession();
          if (current === 'background') return; // left again meanwhile
          // Refresh network status when coming back from background
          networkStatusManager.refresh();
          // Notify auto-events manager for session handling
          if (this.autoEventsManager) {
            this.autoEventsManager.handleAppForeground();
          }
          // iOS: the ATT answer can change while the app is away (the prompt itself, or
          // Settings), so re-read it; a grant re-opens a declined deferred lookup.
          if (Platform.OS === 'ios') {
            await this.refreshAdvertiserInfo();
            void this.rerunDeferredLookupIfAttGranted();
            void this.askDeferredLookupAgain(false);
          }
        }
      });

    } catch (error) {
      errorLog('Error setting up app state monitoring:', error as Error);
    }
  }

  /**
   * Refresh session if needed
   */
  private async refreshSession(): Promise<void> {
    try {
      const { resets } = this;
      const newSessionId = await this.inIdentityOrder(() => this.u.getOrCreateSessionId());
      if (this.resets === resets && newSessionId !== this.state.sessionId) {
        this.state.sessionId = newSessionId;
        debugLog('Session refreshed:', newSessionId);
      }
    } catch (error) {
      errorLog('Error refreshing session:', error as Error);
    }
  }

  /**
   * Cleanup and destroy the SDK
   */
  destroy(): void {
    try {
      debugLog('Destroying Datalyr SDK');

      // Remove app state listener
      if (this.appStateSubscription) {
        this.appStateSubscription.remove();
        this.appStateSubscription = null;
      }

      // Remove network status listener
      if (this.networkStatusUnsubscribe) {
        this.networkStatusUnsubscribe();
        this.networkStatusUnsubscribe = null;
      }

      if (this.askAgainTimer) clearTimeout(this.askAgainTimer);
      this.askAgainTimer = null;
      this.deferredLookupFailed = false;

      // Destroy network status manager
      networkStatusManager.destroy();

      // Tear down attribution + auto-events so destroy()→initialize() doesn't leak the old
      // Linking 'url' subscription / session timers and a fresh init can re-listen.
      attributionManager.destroy();
      if (this.autoEventsManager) {
        this.autoEventsManager.destroy();
        this.autoEventsManager = null;
      }

      // Destroy event queue
      this.eventQueue.destroy();

      // Reset state. `initializing` MUST be cleared too, or a subsequent initialize()
      // hits the idempotent guard and the SDK never re-initializes (silent total loss).
      this.state.initialized = false;
      this.initializing = false;
      this.startRun++;
      this.resetsBeforeStart = this.resets;

      debugLog('Datalyr SDK destroyed');

    } catch (error) {
      errorLog('Error destroying SDK:', error as Error);
    }
  }

  // MARK: - Build hooks

  /** Per-build SKAdNetwork encoder and warning latches (see BuildState). */
  private get build(): BuildState {
    return buildStateFor(this.constructor);
  }

  /** `platform` as sent on every event (see SDKPlatform.normalizePlatformToAndroid). */
  protected platformName(): typeof Platform.OS {
    if (!this.normalizePlatformToAndroid) return Platform.OS;
    return Platform.OS === 'ios' || Platform.OS === 'android' ? Platform.OS : 'android';
  }

  /** The caller's currency, else this build's default (see SDKPlatform.defaultCommerceCurrency). */
  private commerceCurrency(currency: string | undefined): string | undefined {
    // `undefined` only, as the old `currency = 'USD'` parameter default: an explicit null is sent as is.
    return currency === undefined ? this.defaultCommerceCurrency : currency;
  }

  /** Fields that name the build on every event. The bare build sends none. */
  protected variantFields(): { sdk_variant?: 'expo' } {
    return this.variant === 'expo' ? { sdk_variant: 'expo' } : {};
  }

  /** IDs, persisted user, attribution and journey, created in parallel. */
  protected async initializeIdsAndManagers(): Promise<void> {
    const { resets } = this;
    const [visitorId, anonymousId, sessionId] = await Promise.all([
      this.u.getOrCreateVisitorId(),
      this.u.getOrCreateAnonymousId(),
      this.u.getOrCreateSessionId(),
      // These run concurrently but don't return values we need to capture
      this.loadPersistedUserData(),
      this.state.config.enableAttribution
        ? attributionManager.initialize()
        : Promise.resolve(),
      journeyManager.initialize(),
    ]);

    if (this.idsFromReset || this.resets !== resets) {
      await this.storeIds();
    } else {
      this.state.visitorId = visitorId;
      this.state.anonymousId = anonymousId;
      this.state.sessionId = sessionId;
    }
    this.idsLoaded = true;
    this.idsFromReset = false;
  }

  private async storeIds(): Promise<void> {
    // Removed first: if a write fails, the next launch makes new ids, not those of the user who left.
    for (const key of ['ANONYMOUS_ID', 'VISITOR_ID', 'SESSION_ID'] as const) {
      await this.u.Storage.removeItem(this.u.STORAGE_KEYS[key]);
    }
    await this.u.rotateAnonymousId(this.state.anonymousId);
    await this.u.rotateVisitorId(this.state.visitorId);
    await this.u.rotateSessionId(this.state.sessionId);
  }

  /**
   * Wait for one start-up step, but not for ever: events are only saved once initialize() has
   * finished, so a system service that never answers would lose them all. A late answer is
   * still used by the events after it.
   */
  private async withinStartup(what: string, step: Promise<void>): Promise<void> {
    try {
      await withTimeLimit(step, NATIVE_CALL_LIMIT_MS, what);
    } catch (error) {
      errorLog(`${what} failed at start-up; continuing without it:`, error as Error);
    }
  }

  /** Network monitoring and platform integrations, independent, run in parallel. */
  protected async initializePlatformIntegrations(config: DatalyrConfig, stopped: () => boolean = () => false): Promise<void> {
    const platformInitPromises: Promise<void>[] = [
      // Network monitoring
      this.withinStartup('Reading the network status', this.initializeNetworkMonitoring()),
      // Apple Search Ads (iOS only)
      this.withinStartup('Apple Search Ads', appleSearchAdsIntegration.initialize(config.debug, () => {
        if (!stopped()) void this.sendOwedFollowUps();
      })),
      // Google Play Install Referrer (Android only)
      this.withinStartup('Play install referrer', playInstallReferrerIntegration.initialize(() => {
        if (!stopped()) void this.sendOwedFollowUps();
      })),
      // register for SKAdNetwork / AdAttributionKit attribution once at init (iOS-only;
      // the bridge no-ops off-iOS and swallows-and-logs any failure). Without this the first
      // SKAN conversion-value update could be dropped for not being registered.
      this.withinStartup('SKAdNetwork registration', SKAdNetworkBridge.registerForAttribution().then(() => undefined)),
    ];

    // Wait for all platform integrations to complete
    await Promise.all(platformInitPromises);
  }
}
