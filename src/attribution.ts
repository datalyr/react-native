import { Linking, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Storage, STORAGE_KEYS, debugLog, errorLog, generateUUID, parseQueryString } from './utils';
import { classifyInstall, restoredOntoNewInstall, type InstallClassification } from './install-classifier';
import { InstallSignalsBridge } from './native/DatalyrNativeBridge';
import { journeyManager } from './journey';
import { ASK_AGAIN_MAX_REQUESTS } from './deferred-lookup-request';
import { ipNoteLimit } from './ip-note';
import { NATIVE_CALL_LIMIT_MS, withTimeLimit } from './time-limit';

/** The first-launch install classification, decided once (1.8.0). */
export const INSTALL_CLASS_KEY = '@datalyr/install_class';

// Attribution parameter mapping
const ATTRIBUTION_PARAMS = [
  // Datalyr LYR tags (CRITICAL for your system!)
  'lyr', 'datalyr', 'dl_tag', 'dl_campaign',
  
  // Facebook/Meta
  'fbclid', 'fb_click_id', 'fb_action_ids', 'fb_action_types',
  
  // TikTok
  'ttclid', 'tt_click_id', 'tiktok_click_id',
  
  // Google Ads
  'gclid', 'wbraid', 'gbraid', 'dclid',

  // OpenAI Ads
  'oppref',

  // UTM Parameters (Standard)
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'utm_id', 'utm_source_platform', 'utm_creative_format', 'utm_marketing_tactic',
  
  // Partner tracking parameters
  'partner_id', 'affiliate_id', 'referrer_id', 'source_id',
  
  // Other platforms. li_fat_id is LinkedIn's REAL URL param (li_click_id was never
  // sent by LinkedIn — it captured nothing), and irclid is the canonical Impact name. Keep
  // the legacy li_click_id/irclickid whitelisted for one release so nothing in flight is lost.
  'twclid', 'li_click_id', 'li_fat_id', 'msclkid', 'irclickid', 'irclid',

  // Snapchat: the ad appends `ScCid`, which parseQueryString lower-cases to `sccid`. It was
  // never in this list, so it was dropped. Stored as the canonical `sclid` (the name ingest
  // and the web SDK use). `sccid` is listed after `sclid` so the real Snap param wins when a
  // URL carries both.
  'sclid', 'sccid',

  // AppLovin: `aleid` (click id) and `alart` (app-user id). Opaque, kept verbatim.
  'aleid', 'alart',
  
  // Custom attribution parameters
  'click_id', 'campaign_id', 'ad_id', 'adset_id', 'creative_id',
  'placement_id', 'keyword', 'matchtype', 'network', 'device',

  // Meta ad-entity breakdowns, delivered by the Play install referrer (Android) and by
  // the web→app bridge response. `placement` is Meta's own macro name and is NOT the
  // same field as `placement_id` above (Feed/Reels/Story vs an id).
  'placement', 'site_source_name',
];

/**
 * Click ids from the web-attribution match response (deferred IP lookup and email lookup),
 * beyond the original fbclid/gclid/ttclid/gbraid/wbraid, that are gap-filled into
 * AttributionData and copied onto `$web_attribution_matched`.
 */
export const WEB_MATCH_PLATFORM_CLICK_IDS = ['twclid', 'li_fat_id', 'sclid', 'aleid'] as const;

/**
 * App-user ids (not click ids). AppLovin's `alart` is a persistent per-user id, so it is
 * captured and persisted but sent only on the events in APP_USER_ID_EVENTS, never spread
 * onto every event (it would ride every event regardless of ATT / opt-out).
 */
export const APP_USER_ID_KEYS = ['alart'] as const;

/**
 * Events that carry the persisted app-user ids. `$web_attribution_matched` is not here: it
 * carries `alart` only when the lookup response itself returned one (presentWebMatchIds).
 */
export const APP_USER_ID_EVENTS: readonly string[] = ['app_install', '$deep_link'];

/** SDK bookkeeping fields kept in AttributionData that never go on the wire. */
const INTERNAL_ATTRIBUTION_KEYS = ['attribution_captured_at'] as const;

/**
 * True only for an authorized tracking status (3). The cached advertiser info's `att_status`
 * is the ATT status on iOS (0 notDetermined, 1 restricted, 2 denied, 3 authorized) and, on
 * Android, 3 when the advertising id is available and Limit Ad Tracking is off, 2 when it is
 * on, 0 when unavailable. Missing native modules (Expo Go) → unknown → not authorized.
 */
export function isTrackingAuthorized(attStatus: unknown): boolean {
  return attStatus === 3;
}

/**
 * The native ATT status (0 notDetermined, 1 restricted, 2 denied, 3 authorized) from
 * advertiser info, or undefined when it is missing or not one of those values (no
 * native module, non-iOS).
 */
export function attStatusFrom(advertiserInfo: { att_status?: unknown } | null | undefined): 0 | 1 | 2 | 3 | undefined {
  const status = advertiserInfo?.att_status;
  return status === 0 || status === 1 || status === 2 || status === 3 ? status : undefined;
}

/** Display names for the ATT status values, matching Apple's enum case names. */
export const ATT_STATUS_NAMES: Record<0 | 1 | 2 | 3, string> = {
  0: 'notDetermined',
  1: 'restricted',
  2: 'denied',
  3: 'authorized',
};

/**
 * Server miss reason for a deferred lookup it declined to evaluate because the workspace
 * matches iOS installs only with ATT authorized. Not an answer about the match: the
 * lookup stays eligible and re-runs when ATT is granted.
 */
export const ATT_NOT_AUTHORIZED_REASON = 'att_not_authorized';

/**
 * The persisted attribution to spread onto `eventName`: everything except SDK bookkeeping,
 * and except the app-user ids unless the event is one of APP_USER_ID_EVENTS and tracking is
 * authorized (`attStatus`).
 */
export function attributionForEvent(eventName: string, attribution: AttributionData, attStatus?: unknown): AttributionData {
  const out: AttributionData = { ...attribution };
  for (const key of INTERNAL_ATTRIBUTION_KEYS) delete out[key];
  if (!APP_USER_ID_EVENTS.includes(eventName) || !isTrackingAuthorized(attStatus)) {
    for (const key of APP_USER_ID_KEYS) delete out[key];
  }
  return out;
}

/**
 * Final gate on an outgoing event's properties: remove the app-user ids from ANY source
 * (install data, $deep_link URL params, the web-match response, caller properties) unless
 * tracking is authorized. They stay persisted on the device.
 */
export function removeAppUserIdsUnlessAuthorized(eventData: Record<string, any> | undefined, attStatus: unknown): void {
  if (!eventData || isTrackingAuthorized(attStatus)) return;
  for (const key of APP_USER_ID_KEYS) delete eventData[key];
}

/**
 * The ids to copy from a lookup response onto `$web_attribution_matched`: the web-match click
 * ids plus `alart` if the response carries one, as non-empty strings only. Absent ones are
 * left out entirely: the API answers `null`, and an explicit null/undefined key in track()
 * properties would override the same id already persisted in AttributionData.
 */
export function presentWebMatchIds(webAttribution: any): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of [...WEB_MATCH_PLATFORM_CLICK_IDS, ...APP_USER_ID_KEYS]) {
    const v = webAttribution?.[key];
    if (typeof v === 'string' && v !== '') out[key] = v;
  }
  return out;
}

/**
 * Click ids in primary order. The first present one is a touch's `clickIdType`. fbclid >
 * gclid > ttclid is the order the SDK always used; the rest follow the web SDK's CLICK_IDS
 * order, with AppLovin last. `alart` is an app-user id, not a click, so it is not here.
 */
export const CLICK_ID_PRIMARY_ORDER = [
  'fbclid', 'gclid', 'ttclid',
  'gbraid', 'wbraid', 'oppref', 'msclkid', 'twclid', 'li_fat_id', 'sclid', 'dclid',
  'aleid',
] as const;

/** Wire name of the primary click id in `attribution`, or undefined when none is present. */
export function primaryClickIdType(attribution: Record<string, any>): string | undefined {
  // Truthiness, exactly as the original fbclid/gclid/ttclid ternary tested it.
  return CLICK_ID_PRIMARY_ORDER.find((k) => !!attribution[k]);
}

/** Every key that holds an ad's click id. `clickId` is how a DATALYR link's Play referrer names it. */
const CLICK_ID_KEYS = [
  ...CLICK_ID_PRIMARY_ORDER,
  'fb_click_id', 'tt_click_id', 'tiktok_click_id', 'li_click_id', 'irclickid', 'irclid', 'click_id', 'clickId',
];

/** DATALYR's own campaign tags, and the ids of the ad itself. */
const CAMPAIGN_ID_KEYS = ['lyr', 'datalyr', 'dl_tag', 'dl_campaign', 'campaign_id', 'adset_id', 'ad_id', 'creative_id'];

/** Whether stored attribution names an ad or campaign: a click id, a UTM, a DATALYR tag or an ad's id. */
export function hasStoredAd(attribution: Record<string, any>): boolean {
  return [...CLICK_ID_KEYS, ...CAMPAIGN_ID_KEYS].some((key) => !!attribution[key]) ||
    Object.keys(attribution).some((key) => key.startsWith('utm_') && !!attribution[key]);
}

/** Whether a Play referrer names an ad or campaign: a click id, or UTMs other than Play's own for an organic install. */
export function playReferrerHasAd(referrer: Record<string, any>): boolean {
  if (CLICK_ID_KEYS.some((key) => !!referrer[key])) return true;
  return String(referrer.utm_medium ?? '').toLowerCase() !== 'organic' &&
    Object.keys(referrer).some((key) => key.startsWith('utm_') && !!referrer[key] && referrer[key] !== '(not set)');
}

/** `attribution` without what describes an ad, for an event that carries another ad's set. */
export function withoutAd<T extends Record<string, any>>(attribution: T): T {
  const out: Record<string, any> = { ...attribution };
  for (const key of Object.keys(out)) {
    if (AD_KEYS.has(key)) delete out[key];
  }
  return out as T;
}

const AD_KEYS: ReadonlySet<string> = new Set([
  // alart is a user's id, not an ad's.
  ...ATTRIBUTION_PARAMS.filter((key) => key !== 'alart'),
  'campaign_source', 'campaign_medium', 'campaign_name', 'campaign_term', 'campaign_content',
  'fbc', '_fbc', 'deep_link_url', 'attribution_timestamp',
]);

export interface AttributionData {
  // Install Attribution
  install_time?: string;
  first_open_time?: string;
  
  // Datalyr LYR System (CRITICAL!)
  lyr?: string;                    // Main LYR tag for campaign tracking
  datalyr?: string;               // Alternative LYR parameter
  dl_tag?: string;                // Datalyr tag variant
  dl_campaign?: string;           // Datalyr campaign identifier
  
  // Campaign Attribution (UTM)
  utm_source?: string;            // Traffic source (facebook, google, tiktok)
  utm_medium?: string;            // Marketing medium (cpc, social, email)
  utm_campaign?: string;          // Campaign name
  utm_term?: string;              // Paid keywords
  utm_content?: string;           // Ad content/creative
  utm_id?: string;                // Campaign ID
  utm_source_platform?: string;  // Source platform details
  utm_creative_format?: string;   // Creative format
  utm_marketing_tactic?: string;  // Marketing tactic
  
  // Platform Click IDs
  fbclid?: string;                // Facebook Click ID
  ttclid?: string;                // TikTok Click ID
  gclid?: string;                 // Google Click ID
  oppref?: string;                // OpenAI Ads Click ID
  twclid?: string;                // Twitter Click ID
  li_click_id?: string;           // LinkedIn Click ID (legacy; never populated by LinkedIn)
  li_fat_id?: string;             // LinkedIn's real click id (canonical)
  irclickid?: string;             // Impact click id (raw URL param; legacy)
  irclid?: string;                // Impact click id (canonical)
  msclkid?: string;               // Microsoft Click ID
  sclid?: string;                 // Snapchat click id (canonical; captured from ScCid/sccid/sclid)
  aleid?: string;                 // AppLovin click id (opaque)
  alart?: string;                 // AppLovin app-user id (opaque; not a click id). Sent only on APP_USER_ID_EVENTS
  
  // Partner & Affiliate Tracking
  partner_id?: string;            // Partner identifier
  affiliate_id?: string;          // Affiliate identifier
  referrer_id?: string;           // Referrer identifier
  source_id?: string;             // Source identifier
  
  // Campaign Details
  campaign_id?: string;           // Campaign ID
  ad_id?: string;                 // Ad ID
  adset_id?: string;              // Ad Set ID
  creative_id?: string;           // Creative ID
  placement_id?: string;          // Placement ID
  placement?: string;             // Meta {{placement}} — a NAME (Feed/Reels/Story), not an id
  site_source_name?: string;      // Meta {{site_source_name}} — which surface ran the ad (ig/fb/msg)
  keyword?: string;               // Keyword (for search)
  matchtype?: string;             // Match type
  network?: string;               // Ad network
  device?: string;                // Device targeting
  
  // Standard Attribution Fields (mapped from UTM)
  campaign_source?: string;       // Mapped from utm_source
  campaign_medium?: string;       // Mapped from utm_medium
  campaign_name?: string;         // Mapped from utm_campaign
  campaign_term?: string;         // Mapped from utm_term
  campaign_content?: string;      // Mapped from utm_content
  
  // Additional attribution data
  referrer?: string;              // HTTP referrer
  deep_link_url?: string;         // Full deep link URL
  install_referrer?: string;      // Install referrer (Android)
  attribution_timestamp?: string; // When attribution was captured
  attribution_captured_at?: number; // Epoch ms of the last deep-link capture / web merge. SDK
                                    // bookkeeping for the journey freshness check; never sent.
  
  // Custom parameters
  [key: string]: any;
}

export class AttributionManager {
  private attributionData: AttributionData = {};
  private isFirstLaunch: boolean = false;
  private existingUserFirstLaunch: boolean = false;
  private installClassification: InstallClassification | null = null;
  private initialized: boolean = false;
  private deepLinkSubscription: { remove: () => void } | null = null;
  // Set by the SDK: called with the attribution params of every attributable deep link so
  // a `$deep_link` event is tracked (parity with the iOS SDK). Post-install re-engagement
  // clicks otherwise have no event of their own for CAPI / attribution timing.
  private deepLinkHandler: ((params: Record<string, string>, url: string) => void) | null = null;

  setDeepLinkHandler(handler: ((params: Record<string, string>, url: string) => void) | null): void {
    this.deepLinkHandler = handler;
  }
  /**
   * Install time in epoch ms, used to bound the deferred web→app lookup. null when the
   * install time is unknown or unparseable — such a device cannot be bounded by the
   * server's match window and is by definition not a fresh install, so it is not eligible.
   */
  private installTimeMs: number | null = null;

  /**
   * Initialize attribution tracking
   */
  async initialize(): Promise<void> {
    // Idempotent: a repeat initialize() (SDK re-init / hot-reload) must not add a second
    // 'url' listener — addEventListener with a freshly-bound handler is unremovable, so a
    // single deep link would be processed N times (inflating attribution/touchpoints).
    if (this.initialized) {
      debugLog('Attribution manager already initialized');
      return;
    }
    this.initialized = true;
    try {
      debugLog('Initializing attribution manager...');
      
      // Check if this is first launch
      await this.checkFirstLaunch();
      
      // Load existing attribution data
      await this.loadAttributionData();
      
      // Set up deep link listener
      this.setupDeepLinkListener();
      
      // Handle initial deep link (if app was opened from one)
      await this.handleInitialDeepLink();
      
      debugLog('Attribution manager initialized', this.attributionData);
      
    } catch (error) {
      errorLog('Failed to initialize attribution manager:', error as Error);
    }
  }

  /**
   * detect first launch WITHOUT initializing attribution.
   *
   * Install detection is app lifecycle, not attribution — but it lived only
   * inside initialize(), which the SDK skips entirely when
   * `enableAttribution: false`. The consequence was silent and permanent: with
   * that one flag set, `checkFirstLaunch()` never ran, `isFirstLaunch` stayed
   * false, `isInstall()` returned false, and **`app_install` never fired for any
   * user, ever**. Worse, `markInstallTracked()` then never wrote
   * `@datalyr/first_launch_time`, so even re-enabling attribution months later
   * would fire `app_install` dated to that day rather than the real install.
   *
   * Idempotent and safe to call before initialize(); initialize() calls
   * checkFirstLaunch() itself, which is a no-op re-read.
   */
  async detectInstall(options: { existingUserHint?: () => boolean | null | undefined } = {}): Promise<void> {
    const existing = await Storage.getItem<string>('@datalyr/first_launch_time');
    if (existing) {
      // Android: Auto Backup restores app data (our marker included) onto a fresh
      // install before its first launch, so a reinstall or a new device would never
      // fire app_install. Our second marker lives in noBackupFilesDir, which is never
      // restored: marker missing + this package installed after the restored marker's
      // time = a restore. An upgrade from an SDK that never wrote it keeps the old
      // install time and just gets the marker.
      if (Platform.OS === 'android') {
        const signals = await InstallSignalsBridge.getRestoreSignals();
        if (signals && restoredOntoNewInstall(signals, Date.parse(existing), Date.now())) {
          // A reinstall. Store the class first (a kill before the event is queued must not
          // see the restored ids as an older DATALYR build), then drop the restored state:
          // the marker, and the old install's click ids, UTMs and lookup state.
          const restored: InstallClassification = { install_type: 'reinstall', detection_method: 'backup_marker' };
          await Storage.setItem(INSTALL_CLASS_KEY, restored);
          await this.clearAttributionData();
          await journeyManager.clearJourney();
          this.installClassification = restored;
          debugLog('App data restored onto a new install; tracking it as a reinstall');
          await this.checkFirstLaunch();
          return;
        }
        if (signals?.backupMarkerPresent === false) await InstallSignalsBridge.writeInstallMarker();
      }
      await this.checkFirstLaunch();
      return;
    }

    // No install tracked yet: classify this launch once, before any id exists. A class
    // stored by an earlier launch that died before the event was queued is reused, so
    // the files and ids that launch left behind cannot turn a real install into an
    // "existing user" (the old guard did exactly that after a kill).
    let classification = await Storage.getItem<InstallClassification>(INSTALL_CLASS_KEY);
    if (!classification?.install_type) {
      // keys an older DATALYR build left behind. Read RAW, not through Storage:
      // `@datalyr/visitor_id` / `@datalyr/anonymous_id` are written raw by utils.ts, so
      // Storage.getItem's JSON.parse would report a real uuid as absent. Presence is
      // the signal, not the value.
      const evidence = await Promise.all([
        '@datalyr/visitor_id',
        '@datalyr/anonymous_id',
        '@datalyr/user_id',
        '@datalyr/attribution_data',
        '@datalyr/current_session',
        '@datalyr/event_queue',
      ].map((key) => AsyncStorage.getItem(key).catch(() => null)));
      let hint: boolean | null | undefined;
      try {
        hint = options.existingUserHint?.();
      } catch {
        hint = undefined;
      }
      const signals = (await withTimeLimit(InstallSignalsBridge.getInstallSignals(), NATIVE_CALL_LIMIT_MS, 'Reading the install signals')
        .catch(() => null)) ?? {};
      classification = classifyInstall(signals, {
        platform: Platform.OS,
        hint,
        priorSdk: evidence.some((v) => v !== null && v !== undefined),
        now: Date.now(),
      });
      await Storage.setItem(INSTALL_CLASS_KEY, classification);
      debugLog('First SDK launch classified', classification);
    }
    this.installClassification = classification;

    if (classification.install_type === 'existing_user') {
      // Not an install. No first-launch state, and the deferred IP lookup is terminal:
      // this device installed long ago, so no web visit from the last days is its own.
      this.isFirstLaunch = false;
      this.existingUserFirstLaunch = true;
      await this.setLookupValue(STORAGE_KEYS.DEFERRED_LOOKUP_RESOLVED, true);
      return;
    }

    await this.checkFirstLaunch();
  }

  /** How this device's first SDK launch was classified (null once it was tracked). */
  getInstallClassification(): InstallClassification | null {
    return this.installClassification;
  }

  /** True on an existing user's first launch of a build with the SDK (not an install). */
  isExistingUserFirstLaunch(): boolean {
    return this.existingUserFirstLaunch;
  }

  /**
   * Check if this is the first launch and track install
   */
  private async checkFirstLaunch(): Promise<void> {
    try {
      const firstLaunchTime = await Storage.getItem<string>('@datalyr/first_launch_time');
      
      if (!firstLaunchTime && this.existingUserFirstLaunch) {
        this.isFirstLaunch = false;
        return;
      }
      if (!firstLaunchTime) {
        // This is the first launch
        this.isFirstLaunch = true;
        const installTime = new Date().toISOString();

        this.attributionData.install_time = installTime;
        this.attributionData.first_open_time = installTime;
        this.installTimeMs = Date.parse(installTime);

        // do NOT persist the first-launch marker here. It is committed by
        // markInstallTracked() AFTER app_install is enqueued — so a crash/kill between init and
        // the app_install track re-detects the install next launch instead of losing it forever.
        // (install_time above is in-memory; the isInstall() gate reads isFirstLaunch, not storage.)
        debugLog('First launch detected, install time:', installTime);
      } else {
        this.isFirstLaunch = false;
        this.attributionData.install_time = firstLaunchTime;
        const parsed = Date.parse(firstLaunchTime);
        this.installTimeMs = Number.isNaN(parsed) ? null : parsed;
        debugLog('Returning user, install time:', firstLaunchTime);
      }
    } catch (error) {
      errorLog('Error checking first launch:', error as Error);
    }
  }

  /**
   * Load persisted attribution data
   */
  private async loadAttributionData(): Promise<void> {
    try {
      const savedData = await Storage.getItem<AttributionData>(STORAGE_KEYS.ATTRIBUTION_DATA);
      if (savedData) {
        this.attributionData = { ...this.attributionData, ...savedData };
        // Installs from older releases persisted only `li_click_id`. Keep reading it and fill
        // the canonical `li_fat_id` (the only LinkedIn key ingest reads) when that is empty.
        if (this.attributionData.li_click_id && !this.attributionData.li_fat_id) {
          this.attributionData.li_fat_id = this.attributionData.li_click_id;
        }
        debugLog('Loaded attribution data:', this.attributionData);
      }
    } catch (error) {
      errorLog('Error loading attribution data:', error as Error);
    }
  }

  /**
   * Save attribution data to storage
   */
  private async saveAttributionData(): Promise<void> {
    try {
      await Storage.setItem(STORAGE_KEYS.ATTRIBUTION_DATA, this.attributionData);
      debugLog('Attribution data saved');
    } catch (error) {
      errorLog('Error saving attribution data:', error as Error);
    }
  }

  /**
   * Set up deep link listener for when app is already running
   */
  private setupDeepLinkListener(): void {
    try {
      // Keep the subscription so destroy() can remove it (modern RN's addEventListener
      // returns an EmitterSubscription with .remove()).
      this.deepLinkSubscription = Linking.addEventListener(
        'url',
        this.handleDeepLink.bind(this)
      ) as unknown as { remove: () => void };
      debugLog('Deep link listener set up');
    } catch (error) {
      errorLog('Error setting up deep link listener:', error as Error);
    }
  }

  /**
   * Remove the deep-link listener and allow a fresh initialize() (SDK teardown).
   */
  destroy(): void {
    try {
      this.deepLinkSubscription?.remove?.();
      this.deepLinkSubscription = null;
      this.initialized = false;
      debugLog('Attribution manager destroyed');
    } catch (error) {
      errorLog('Error destroying attribution manager:', error as Error);
    }
  }

  /**
   * Handle initial deep link when app is opened from background
   */
  private async handleInitialDeepLink(): Promise<void> {
    try {
      const handled = Linking.getInitialURL().then(async (initialUrl) => {
        if (!initialUrl) return;
        await this.handleDeepLink({ url: initialUrl });
        debugLog('Handled initial deep link:', initialUrl);
      });
      // Start-up goes on without a system that does not answer; a late link is still used.
      await withTimeLimit(handled, NATIVE_CALL_LIMIT_MS, 'Reading the initial link');
    } catch (error) {
      errorLog('Error handling initial deep link:', error as Error);
    }
  }

  /**
   * Handle deep link URL and extract attribution parameters
   */
  private async handleDeepLink(event: { url: string }): Promise<void> {
    try {
      const url = event.url;
      debugLog('Processing deep link:', url);
      
      // Store the deep link URL
      this.attributionData.deep_link_url = url;
      
      // Extract parameters from URL
      const urlParams = this.extractUrlParameters(url);
      
      // Process attribution parameters
      await this.processAttributionParameters(urlParams);
      
      // Save updated attribution data
      await this.saveAttributionData();

      const attributable = Object.keys(urlParams).some((k) =>
        /^(lyr|utm_|fbclid|gclid|ttclid|gbraid|wbraid|msclkid|dclid|sccid|sclid|oppref|twclid|li_fat_id|aleid|alart)/.test(k)
      );
      if (attributable && this.deepLinkHandler) {
        try { this.deepLinkHandler(urlParams, url); } catch (e) { errorLog('deep link handler failed', e as Error); }
      }

    } catch (error) {
      errorLog('Error handling deep link:', error as Error);
    }
  }

  /**
   * Extract parameters from URL
   */
  private extractUrlParameters(url: string): Record<string, string> {
    try {
      // Dependency-free parse — must NOT use `new URL().searchParams` /
      // `new URLSearchParams(str)`: RN core (Hermes) ships throwing stubs for those,
      // which silently dropped EVERY deep-link attribution param on bare RN. The
      // shared parser handles both the query (?) and the fragment (#).
      const params = parseQueryString(url);
      debugLog('Extracted URL parameters:', params);
      return params;
    } catch (error) {
      errorLog('Error extracting URL parameters:', error as Error);
      return {};
    }
  }

  /**
   * Process and store attribution parameters
   */
  private async processAttributionParameters(params: Record<string, string>): Promise<void> {
    try {
      let hasNewAttribution = false;
      
      // Process each attribution parameter
      ATTRIBUTION_PARAMS.forEach(paramName => {
        const value = params[paramName.toLowerCase()];
        if (value) {
          // Map to standard attribution fields
          switch (paramName.toLowerCase()) {
            // Datalyr LYR System (PRIORITY!)
            case 'lyr':
            case 'datalyr':
            case 'dl_tag':
              this.attributionData.lyr = value;
              debugLog(`🎯 LYR tag captured: ${value}`);
              break;
            case 'dl_campaign':
              this.attributionData.dl_campaign = value;
              break;
              
            // UTM Parameters (store both raw and mapped)
            case 'utm_source':
              this.attributionData.utm_source = value;
              this.attributionData.campaign_source = value; // Also map to standard field
              break;
            case 'utm_medium':
              this.attributionData.utm_medium = value;
              this.attributionData.campaign_medium = value;
              break;
            case 'utm_campaign':
              this.attributionData.utm_campaign = value;
              this.attributionData.campaign_name = value;
              break;
            case 'utm_term':
              this.attributionData.utm_term = value;
              this.attributionData.campaign_term = value;
              break;
            case 'utm_content':
              this.attributionData.utm_content = value;
              this.attributionData.campaign_content = value;
              break;
            case 'utm_id':
              this.attributionData.utm_id = value;
              break;
            case 'utm_source_platform':
              this.attributionData.utm_source_platform = value;
              break;
            case 'utm_creative_format':
              this.attributionData.utm_creative_format = value;
              break;
            case 'utm_marketing_tactic':
              this.attributionData.utm_marketing_tactic = value;
              break;
              
            // Platform Click IDs
            case 'fbclid':
            case 'fb_click_id':
              this.attributionData.fbclid = value;
              break;
            case 'ttclid':
            case 'tt_click_id':
            case 'tiktok_click_id':
              this.attributionData.ttclid = value;
              break;
            case 'gclid':
              this.attributionData.gclid = value;
              break;
            case 'oppref':
              this.attributionData.oppref = value;
              break;
            case 'twclid':
              this.attributionData.twclid = value;
              break;
            // LinkedIn — li_fat_id is the real param and the canonical wire name.
            // A legacy li_click_id maps to the canonical field too (store both for one release).
            case 'li_fat_id':
              this.attributionData.li_fat_id = value;
              break;
            case 'li_click_id':
              this.attributionData.li_click_id = value;
              this.attributionData.li_fat_id = this.attributionData.li_fat_id || value;
              break;
            // Impact — irclid is canonical; irclickid is the raw URL param (rename it).
            case 'irclid':
              this.attributionData.irclid = value;
              break;
            case 'irclickid':
              this.attributionData.irclickid = value;
              this.attributionData.irclid = this.attributionData.irclid || value;
              break;
            case 'msclkid':
              this.attributionData.msclkid = value;
              break;
            // Snapchat: ScCid (lower-cased to sccid by the parser) is the real param, sclid the canonical stored name.
            case 'sclid':
            case 'sccid':
              this.attributionData.sclid = value;
              break;
            case 'aleid':
              this.attributionData.aleid = value;
              break;
            case 'alart':
              this.attributionData.alart = value;
              break;
              
            // Partner & Affiliate
            case 'partner_id':
              this.attributionData.partner_id = value;
              break;
            case 'affiliate_id':
              this.attributionData.affiliate_id = value;
              break;
            case 'referrer_id':
              this.attributionData.referrer_id = value;
              break;
            case 'source_id':
              this.attributionData.source_id = value;
              break;
              
            // Campaign Details
            case 'campaign_id':
              this.attributionData.campaign_id = value;
              break;
            case 'ad_id':
              this.attributionData.ad_id = value;
              break;
            case 'adset_id':
              this.attributionData.adset_id = value;
              break;
            case 'creative_id':
              this.attributionData.creative_id = value;
              break;
            case 'placement_id':
              this.attributionData.placement_id = value;
              break;
            case 'placement':
              this.attributionData.placement = value;
              break;
            case 'site_source_name':
              this.attributionData.site_source_name = value;
              break;
            case 'keyword':
              this.attributionData.keyword = value;
              break;
            case 'matchtype':
              this.attributionData.matchtype = value;
              break;
            case 'network':
              this.attributionData.network = value;
              break;
            case 'device':
              this.attributionData.device = value;
              break;
              
            default:
              // Store other parameters as-is (for custom tracking)
              this.attributionData[paramName] = value;
          }
          
          hasNewAttribution = true;
          debugLog(`Attribution parameter captured: ${paramName} = ${value}`);
        }
      });
      
      if (hasNewAttribution) {
        // Store timestamp of when attribution was captured
        this.attributionData.attribution_timestamp = new Date().toISOString();
        // Numeric capture time so the init-time journey recorder can tell a fresh touch from
        // a relaunch over stale persisted attribution (as in the iOS SDK).
        this.attributionData.attribution_captured_at = Date.now();
        
        debugLog('Updated attribution data:', this.attributionData);
      }
      
    } catch (error) {
      errorLog('Error processing attribution parameters:', error as Error);
    }
  }

  /**
   * Get current attribution data
   */
  getAttributionData(): AttributionData {
    return { ...this.attributionData };
  }

  /**
   * Check if this is a first launch (install)
   */
  isInstall(): boolean {
    return this.isFirstLaunch;
  }

  /**
   * commit the first-launch marker AFTER app_install has been enqueued. Until this runs,
   * a relaunch re-detects the install (checkFirstLaunch finds no marker → isFirstLaunch=true) and
   * re-fires app_install — so a crash between init and the app_install track can't permanently
   * lose install attribution (the single most valuable mobile event).
   */
  async markInstallTracked(): Promise<void> {
    const installTime = this.attributionData.install_time || new Date().toISOString();
    await Storage.setItem('@datalyr/first_launch_time', installTime);
    await InstallSignalsBridge.writeInstallMarker();
    await Storage.removeItem(INSTALL_CLASS_KEY);
    this.existingUserFirstLaunch = false;
  }

  /**
   * Deferred web→app lookup eligibility.
   *
   * The IP lookup is the ONLY web→app bridge for web-ad → app-install campaigns, and it
   * runs during initialize() — exactly when a freshly installed device is least likely to
   * have a usable network (store hand-off, captive portal, airplane mode). First launch is
   * therefore the wrong gate: isFirstLaunch records that a launch was OBSERVED, and is
   * spent whether or not the request ever reached the server, so one offline cold start
   * forfeited attribution for the life of the install. Eligibility is instead "the server
   * has not given a definitive answer".
   *
   * Two hard bounds, so retrying can never continue indefinitely:
   * - the server only matches a web touch to this IP within its match window, so past
   *   that window from install there is nothing left to match and elapsed time can
   *   never shrink back;
   * - the attempt counter is persisted BEFORE each request is issued, so attempts are
   *   spent even by requests that never return (process killed mid-flight, hung socket),
   *   and a device with a broken or rolled-back clock still runs out.
   *
   * This MUST NOT be tighter than the server's match reach, or the SDK stops asking
   * while the server would still have answered — the original 60-minute bound sat
   * against a server configured for 180 and forfeited two thirds of the window. Now
   * 7 days, matching the server's tier-2 device-signal matcher
   * (DEFERRED_FP_MATCH_MAX_DAYS): the click history is server-side, so a device that
   * was offline at install — or whose first attempts failed in transit — can still
   * recover its attribution days later. The attempt cap, not the window, bounds the
   * request volume. Keep in lockstep with the Swift SDK's
   * AttributionManager.deferredLookupWindow.
   */
  private static readonly DEFERRED_LOOKUP_WINDOW_MS = 7 * 24 * 3600 * 1000;
  private static readonly MAX_DEFERRED_LOOKUP_ATTEMPTS = 3;

  // The lookup's attempts, requests, sent and resolved values, in memory too: when the phone's
  // storage is full the limits and the reset rule must still hold.
  private lookupState = new Map<string, { value: unknown; saved: boolean }>();

  private async lookupValue<T>(key: string): Promise<T | null> {
    const known = this.lookupState.get(key);
    if (known && !known.saved) return known.value as T | null;
    try {
      const stored = await AsyncStorage.getItem(key);
      return stored === null || stored === undefined ? null : JSON.parse(stored);
    } catch {
      return (known?.value ?? null) as T | null;
    }
  }

  private async setLookupValue(key: string, value: number | boolean | null): Promise<void> {
    const entry = { value, saved: false };
    this.lookupState.set(key, entry);
    try {
      if (value === null) await AsyncStorage.removeItem(key);
      else await AsyncStorage.setItem(key, JSON.stringify(value));
      entry.saved = true;
    } catch (error) {
      errorLog(`Failed to store ${key}; keeping it in memory:`, error as Error);
    }
  }

  /**
   * Whether the deferred web→app IP lookup should be attempted on this launch.
   */
  async shouldAttemptDeferredLookup(): Promise<boolean> {
    await this.closingDeferredLookup;
    const resolved = await this.lookupValue<boolean>(STORAGE_KEYS.DEFERRED_LOOKUP_RESOLVED);
    if (resolved === true) {
      return false;
    }

    if (this.installTimeMs === null) {
      debugLog('Deferred lookup not attempted: install time unknown');
      return false;
    }

    const elapsed = Date.now() - this.installTimeMs;
    if (elapsed < 0 || elapsed >= AttributionManager.DEFERRED_LOOKUP_WINDOW_MS) {
      debugLog('Deferred lookup not attempted: outside the server IP match window');
      return false;
    }

    const attempts = (await this.lookupValue<number>(STORAGE_KEYS.DEFERRED_LOOKUP_ATTEMPTS)) || 0;
    if (attempts >= AttributionManager.MAX_DEFERRED_LOOKUP_ATTEMPTS) {
      debugLog(`Deferred lookup not attempted: attempt limit reached (${attempts})`);
      return false;
    }

    return true;
  }

  /**
   * The install time (first SDK launch on this install) in epoch ms, or null when unknown.
   * Sent with the deferred lookup as `install_time`.
   */
  installTimeMsValue(): number | null {
    return this.installTimeMs;
  }

  /**
   * Minutes since install, or null when the install time is unknown. Drives the
   * ingest-lag retry: a `no_candidates` answer in the first hour may just mean the
   * click has not landed in the analytics store yet.
   */
  installAgeMinutes(): number | null {
    if (this.installTimeMs === null) return null;
    const elapsed = Date.now() - this.installTimeMs;
    return elapsed >= 0 ? elapsed / 60000 : null;
  }

  /**
   * Count an issued lookup request. Called BEFORE the request goes out so an attempt that
   * never returns still consumes budget.
   */
  async recordDeferredLookupAttempt(): Promise<void> {
    const attempts = (await this.lookupValue<number>(STORAGE_KEYS.DEFERRED_LOOKUP_ATTEMPTS)) || 0;
    await this.setLookupValue(STORAGE_KEYS.DEFERRED_LOOKUP_ATTEMPTS, attempts + 1);
  }

  /**
   * A request is about to go out and may reach the server. Every one, the timeout retry too.
   * Call it before recordDeferredLookupAttempt(). Returns whether an earlier request may have
   * reached the server, for reopenDeclinedDeferredLookup().
   */
  async recordDeferredLookupSent(): Promise<boolean> {
    const before = await this.mayHaveReachedServer();
    await this.setLookupValue(STORAGE_KEYS.DEFERRED_LOOKUP_SENT, true);
    await this.setLookupValue(STORAGE_KEYS.DEFERRED_LOOKUP_REQUESTS, (await this.deferredLookupRequests()) + 1);
    return before;
  }

  private async mayHaveReachedServer(): Promise<boolean> {
    const [sent, attempts] = await Promise.all([
      this.lookupValue<boolean>(STORAGE_KEYS.DEFERRED_LOOKUP_SENT),
      this.lookupValue<number>(STORAGE_KEYS.DEFERRED_LOOKUP_ATTEMPTS),
    ]);
    // Versions before this one stored only the attempts, each for a request that was sent.
    return sent ?? (attempts || 0) > 0;
  }

  /** Requests issued on this install, the timeout retries included. */
  async deferredLookupRequests(): Promise<number> {
    return (await this.lookupValue<number>(STORAGE_KEYS.DEFERRED_LOOKUP_REQUESTS)) || 0;
  }

  /**
   * Whether the lookup may be asked again in the same launch: one attempt always stays free for
   * a later launch, which may have a better network.
   */
  async mayAskDeferredLookupAgain(): Promise<boolean> {
    const attempts = (await this.lookupValue<number>(STORAGE_KEYS.DEFERRED_LOOKUP_ATTEMPTS)) || 0;
    return attempts < AttributionManager.MAX_DEFERRED_LOOKUP_ATTEMPTS - 1 &&
      (await this.deferredLookupRequests()) < ASK_AGAIN_MAX_REQUESTS;
  }

  private closingDeferredLookup: Promise<void> = Promise.resolve();

  /**
   * reset(): a lookup that may have reached the server is not asked again, or the ad click of
   * the user who left could go to the next one. One that never left the phone stays open.
   * Reads the state at the moment of the call.
   */
  closeDeferredLookupIfSent(): Promise<void> {
    const sent = this.mayHaveReachedServer();
    this.closingDeferredLookup = this.closingDeferredLookup.then(async () => {
      if (await sent) await this.markDeferredLookupResolved();
    });
    return this.closingDeferredLookup;
  }

  /**
   * The server declined to look (`att_not_authorized`): as if the request was never sent. A
   * reset() while it was in the air closed the lookup; that is undone. Not when an earlier
   * request may have reached the server (`sentBefore`): its answer may be about the user who left.
   */
  async reopenDeclinedDeferredLookup(sentBefore: boolean): Promise<void> {
    if (sentBefore) return;
    await this.closingDeferredLookup;
    await this.setLookupValue(STORAGE_KEYS.DEFERRED_LOOKUP_SENT, false);
    await this.setLookupValue(STORAGE_KEYS.DEFERRED_LOOKUP_RESOLVED, null);
  }

  /**
   * Give back the attempt spent by a request the server declined to evaluate because ATT
   * is not authorized (`reason: 'att_not_authorized'`). That answer says nothing about
   * the match, so it must not use up the budget the lookup needs once ATT is granted.
   */
  async refundDeferredLookupAttempt(): Promise<void> {
    const attempts = (await this.lookupValue<number>(STORAGE_KEYS.DEFERRED_LOOKUP_ATTEMPTS)) || 0;
    await this.setLookupValue(STORAGE_KEYS.DEFERRED_LOOKUP_ATTEMPTS, Math.max(0, attempts - 1));
  }

  /**
   * False once the server has answered definitively. Gates the timeout retry, which
   * belongs to an attempt already counted and so skips the attempt cap.
   */
  async isDeferredLookupOpen(): Promise<boolean> {
    await this.closingDeferredLookup;
    return (await this.lookupValue<boolean>(STORAGE_KEYS.DEFERRED_LOOKUP_RESOLVED)) !== true;
  }

  /**
   * Record that the server answered definitively — matched or not. Terminal: a genuine
   * "no web touch for this IP" must not re-ask on every launch.
   */
  async markDeferredLookupResolved(): Promise<void> {
    await this.setLookupValue(STORAGE_KEYS.DEFERRED_LOOKUP_RESOLVED, true);
    debugLog('Deferred lookup resolved; no further attempts this install');
  }

  /**
   * Track install event with attribution data
   */
  async trackInstall(): Promise<AttributionData> {
    if (this.isFirstLaunch) {
      debugLog('Tracking app install with attribution:', this.attributionData);
      
      // Add install-specific data
      const installData: AttributionData = {
        ...this.attributionData,
        event_type: 'install',
        install_id: generateUUID(),
      };
      
      return installData;
    }
    
    return this.attributionData;
  }

  /**
   * Merge web attribution data into mobile session
   * Called when web-to-app attribution is resolved via email
   */
  async mergeWebAttribution(webAttribution: any): Promise<void> {
    debugLog('Merging web attribution data:', webAttribution);

    // Gap-fill only (don't overwrite existing device attribution) — web attribution
    // takes precedence for first-touch ONLY where we have nothing locally.
    const gapFill = (key: string, value: any) => {
      if (value != null && value !== '' && !this.attributionData[key]) {
        this.attributionData[key] = value;
      }
    };

    gapFill('fbclid', webAttribution.fbclid);
    gapFill('gclid', webAttribution.gclid);
    gapFill('ttclid', webAttribution.ttclid);
    gapFill('oppref', webAttribution.oppref);

    // Google privacy-safe click IDs (iOS App / Web-to-App campaigns) — these are exactly
    // the IDs the web→app recovery exists for, but were previously DROPPED, so they never
    // reached subsequent events / getRevenueCatAttributes / survived an app restart.
    gapFill('gbraid', webAttribution.gbraid);
    gapFill('wbraid', webAttribution.wbraid);

    // X, LinkedIn, Snapchat and AppLovin click ids. The lookup response already carried
    // twclid / li_fat_id / sclid and they were dropped here, so a matched install from those
    // platforms reached later events with no click id.
    for (const key of WEB_MATCH_PLATFORM_CLICK_IDS) {
      gapFill(key, webAttribution[key]);
    }

    // Meta cookies — emit BOTH the bare and underscore-prefixed keys (the server reads
    // `_fbp`/`_fbc`).
    gapFill('fbp', webAttribution.fbp);
    gapFill('fbc', webAttribution.fbc);
    gapFill('_fbp', webAttribution.fbp);
    gapFill('_fbc', webAttribution.fbc);

    // Datalyr LYR tag (campaign attribution) if the lookup carries it.
    gapFill('lyr', webAttribution.lyr);

    // UTM parameters
    gapFill('utm_source', webAttribution.utm_source);
    gapFill('utm_medium', webAttribution.utm_medium);
    gapFill('utm_campaign', webAttribution.utm_campaign);
    gapFill('utm_content', webAttribution.utm_content);
    gapFill('utm_term', webAttribution.utm_term);

    // Ad ENTITY ids recovered from the matched web click. Without these the app side knew
    // the campaign only by NAME (the UTMs above), and a name join back to synced spend
    // breaks retroactively the moment a buyer renames a campaign mid-flight — so an
    // install could be perfectly matched and still land in the unattributed bucket a week
    // later. `placement` / `site_source_name` carry no join duty; they are Meta breakdowns.
    gapFill('campaign_id', webAttribution.campaign_id);
    gapFill('adset_id', webAttribution.adset_id);
    gapFill('ad_id', webAttribution.ad_id);
    gapFill('placement', webAttribution.placement);
    gapFill('site_source_name', webAttribution.site_source_name);

    // Store web visitor ID for cross-device tracking
    if (webAttribution.visitor_id) {
      this.attributionData.web_visitor_id = webAttribution.visitor_id;
    }

    // A web→app merge is a fresh attribution event (as in the iOS SDK): stamp the capture time so
    // the next journey record treats it as new rather than a relaunch over stale data.
    this.attributionData.attribution_captured_at = Date.now();

    // Persist merged data. AWAIT it — the one-shot web match may fire right before the app
    // is killed, and a fire-and-forget save could lose the recovered IDs entirely.
    await this.saveAttributionData();

    debugLog('Web attribution merged successfully');
  }

  /**
   * Set custom attribution data
   */
  async setAttributionData(data: Partial<AttributionData>): Promise<void> {
    this.attributionData = { ...this.attributionData, ...data };
    await this.saveAttributionData();
    debugLog('Custom attribution data set:', data);
  }

  /**
   * Clear attribution data (for testing)
   */
  async clearAttributionData(): Promise<void> {
    this.attributionData = {};
    this.installTimeMs = null;
    await Storage.removeItem(STORAGE_KEYS.ATTRIBUTION_DATA);
    await Storage.removeItem('@datalyr/first_launch_time');
    // The deferred-lookup state is scoped to the install this marker describes; leaving it
    // behind a wiped marker would make the "fresh install" this simulates ineligible.
    await this.setLookupValue(STORAGE_KEYS.DEFERRED_LOOKUP_RESOLVED, null);
    await this.setLookupValue(STORAGE_KEYS.DEFERRED_LOOKUP_ATTEMPTS, null);
    await this.setLookupValue(STORAGE_KEYS.DEFERRED_LOOKUP_SENT, null);
    await this.setLookupValue(STORAGE_KEYS.DEFERRED_LOOKUP_REQUESTS, null);
    await ipNoteLimit.clear();
    // Google Play's answer is about that install too (a restored backup brings the old one).
    await Storage.removeItem(STORAGE_KEYS.PLAY_REFERRER);
    await Storage.removeItem(STORAGE_KEYS.PLAY_REFERRER_FOLLOW_UP_OWED);
    await Storage.removeItem(STORAGE_KEYS.PLAY_REFERRER_RETIRED);
    debugLog('Attribution data cleared');
  }

  /**
   * Clear attribution for a user reset (logout→login on a shared device).
   *
   * Unlike clearAttributionData(), this PRESERVES the first-launch marker: wiping it
   * would make the next launch look like a fresh install, re-running install tracking
   * AND the deferred IP web-attribution lookup — which would re-import the previous
   * user's web click-ids into the new user, exactly the cross-user bleed reset() exists
   * to prevent. install_time is kept in memory too (it's device-install metadata, not
   * user-scoped), so subsequent events still carry it.
   *
   * For the same reason the deferred-lookup state (resolved/attempts) is deliberately NOT
   * cleared here: the IP match is a per-INSTALL device fact, and re-opening it on logout
   * would re-import one user's web touch into the next user's identity. reset() also closes
   * a lookup that is still open, unless it never left the phone (closeDeferredLookupIfSent).
   */
  async clearAttributionForReset(): Promise<void> {
    const installTime = this.attributionData.install_time;
    this.attributionData = {};
    if (installTime) {
      this.attributionData.install_time = installTime;
    }
    await Storage.removeItem(STORAGE_KEYS.ATTRIBUTION_DATA);
    debugLog('Attribution data cleared for reset (install marker preserved)');
  }

  /**
   * Get attribution summary for debugging
   */
  getAttributionSummary(): {
    hasAttribution: boolean;
    isInstall: boolean;
    source: string;
    campaign: string;
    clickIds: string[];
  } {
    const clickIds = [];
    if (this.attributionData.fbclid) clickIds.push(`fbclid: ${this.attributionData.fbclid}`);
    if (this.attributionData.ttclid) clickIds.push(`ttclid: ${this.attributionData.ttclid}`);
    if (this.attributionData.gclid) clickIds.push(`gclid: ${this.attributionData.gclid}`);
    if (this.attributionData.oppref) clickIds.push(`oppref: ${this.attributionData.oppref}`);
    
    return {
      hasAttribution: Object.keys(this.attributionData).length > 2, // More than just install times
      isInstall: this.isFirstLaunch,
      source: this.attributionData.campaign_source || 'unknown',
      campaign: this.attributionData.campaign_name || 'unknown',
      clickIds,
    };
  }
}

// Export singleton instance
export const attributionManager = new AttributionManager(); 