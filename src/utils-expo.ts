import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform, Dimensions } from 'react-native';
import * as Application from 'expo-application';
import * as Device from 'expo-device';
import * as Network from 'expo-network';
import 'react-native-get-random-values';
import { v4 as uuidv4 } from 'uuid';
import { isDebugLogging } from './debug-log';

// Storage keys
export const STORAGE_KEYS = {
  VISITOR_ID: '@datalyr/visitor_id',
  ANONYMOUS_ID: '@datalyr/anonymous_id',  // Persistent anonymous identifier
  SESSION_ID: '@datalyr/session_id',
  SESSION_START: '@datalyr/session_start',
  USER_ID: '@datalyr/user_id',
  USER_PROPERTIES: '@datalyr/user_properties',
  // 'true' while the persisted USER_ID is a provisional (pre-login) id. Byte-identical
  // in utils.ts and utils-expo.ts (both builds share one AsyncStorage namespace).
  USER_ID_PROVISIONAL: '@datalyr/user_id_provisional',
  EVENT_QUEUE: '@datalyr/event_queue',
  // The queue's further pages, when it holds more than one (see QueueStore).
  EVENT_QUEUE_PAGES: '@datalyr/event_queue_pages',
  // Parity with utils.ts. event-queue.ts is shared and imports STORAGE_KEYS from
  // './utils', so the dead-letter store already worked on Expo — but leaving the
  // key absent here is the same drift that made LAST_IDENTITY_HASH a
  // no-op. Kept in lockstep and enforced by tests/identify-dedupe.test.ts.
  DEAD_LETTER_QUEUE: '@datalyr/dead_letter_queue',
  // Persisted count of events the SDK gave up on, by reason (queue/dead-letter caps,
  // final 4xx refusals, expired dead letters). See EventQueue.countDropped().
  DROPPED_EVENT_COUNTS: '@datalyr/dropped_event_counts',
  ATTRIBUTION_DATA: '@datalyr/attribution_data',
  INSTALL_TIME: '@datalyr/install_time',
  LAST_APP_VERSION: '@datalyr/last_app_version',
  LAST_SESSION_TIME: '@datalyr/last_session_time',
  DEVICE_ID: '@datalyr/device_id',
  // Hash of the last identify() that actually emitted (the stored key string keeps
  // its original name so existing installs keep their dedup state), so a host app
  // calling identify() on every launch/screen does not re-emit unchanged
  // identity. Cleared by reset(). See identifyUser().
  //
  // MUST stay byte-identical to utils.ts's value — bare RN and Expo share one
  // AsyncStorage namespace, so a divergent key would silently give an app that
  // switches entry points two independent identity hashes and re-emit once per
  // switch. This key was present in utils.ts from 1.7.15 but MISSING here,
  // which made the whole suppression a no-op on Expo (see CHANGELOG 1.7.16).
  LAST_IDENTITY_HASH: '@datalyr/last_identity_fingerprint',
  // Deferred web→app IP-lookup state. Mirrors utils.ts — attribution.ts is shared and
  // reads these through './utils', so the values MUST stay byte-identical (both builds
  // share one AsyncStorage namespace).
  DEFERRED_LOOKUP_RESOLVED: '@datalyr/deferred_lookup_resolved',
  DEFERRED_LOOKUP_ATTEMPTS: '@datalyr/deferred_lookup_attempts',
  // Whether a lookup may have reached the server without a usable answer (true/false), and
  // how many requests went out in all. No id is stored with them.
  DEFERRED_LOOKUP_SENT: '@datalyr/deferred_lookup_sent',
  DEFERRED_LOOKUP_REQUESTS: '@datalyr/deferred_lookup_requests',
  // Set when the server declined the lookup for ATT while the native module was missing
  // (no ATT status to send); lookups are skipped until the module reports a status.
  DEFERRED_LOOKUP_NEEDS_ATT_STATUS: '@datalyr/deferred_lookup_needs_att_status',
  // The IPv4 requests of this install, and set once a note is in a stored event (ip-note.ts).
  IP_NOTE_REQUESTS: '@datalyr/ip_note_requests',
  IP_NOTE_USED: '@datalyr/ip_note_used',
  // Not used since ipEchoHost is ignored. Kept because STORAGE_KEYS is public.
  IP_ECHO_ATTEMPTED: '@datalyr/ip_echo_attempted',
  // app_install went out before Apple Search Ads answered: `$asa_attribution` follows once.
  ASA_FOLLOW_UP_OWED: '@datalyr/asa_follow_up_owed',
  // Android: Google Play's answer about this install. The second one is as
  // above: app_install went out before it, so `$install_referrer` follows once.
  PLAY_REFERRER: '@datalyr/play_referrer',
  PLAY_REFERRER_FOLLOW_UP_OWED: '@datalyr/play_referrer_follow_up_owed',
  // A signed-in user logged out: the answer was about them and is not used or asked for again.
  PLAY_REFERRER_RETIRED: '@datalyr/play_referrer_retired',
  // iOS: tracking was allowed mid-launch, so that launch's events went without the IDFA.
  ATT_ID_WITHHELD: '@datalyr/att_id_withheld',
} as const;

// Debug logging: prints in a development build or with `debug: true`.
export const debugLog = (message: string, ...args: any[]) => {
  if (isDebugLogging()) {
    console.log(`[Datalyr] ${message}`, ...args);
  }
};

export const errorLog = (message: string, error?: Error) => {
  // Unconditional (matches utils.ts): dropped events, dead-letter moves and bad keys
  // must be visible in release builds, not only under __DEV__.
  if (error !== undefined) {
    console.warn(`[Datalyr Error] ${message}`, error);
  } else {
    console.warn(`[Datalyr Error] ${message}`);
  }
};

// UUID generation
export const generateUUID = (): string => {
  return uuidv4();
};

// unify the session-id FORMAT with the bare build (utils.ts) — `sess_<ts>_<rand>` — so
// both variants' context.session_id look identical. Expo previously used a bare UUID here.
export const generateSessionId = (): string => {
  return `sess_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
};

/**
 * Derive an ISO-3166-1 alpha-2 country code from a BCP-47 locale tag.
 * Mirrors utils.ts — see that file for the rationale. Kept duplicated rather
 * than re-exported because the Expo build deliberately doesn't pull from
 * utils.ts (which transitively imports react-native-device-info).
 */
export const deriveCountryFromLocale = (locale: string | undefined | null): string | null => {
  if (!locale) return null;
  // BCP-47 may include a script subtag before the region (e.g. zh-Hant-TW), so scan
  // ALL post-language segments for the first ISO-3166-1 alpha-2 region, not just [1].
  for (const seg of locale.split(/[-_]/).slice(1)) {
    const upper = seg.toUpperCase();
    if (/^[A-Z]{2}$/.test(upper)) return upper;
  }
  return null;
};

// Storage utilities
export const Storage = {
  async getItem<T>(key: string): Promise<T | null> {
    try {
      const value = await AsyncStorage.getItem(key);
      return value ? JSON.parse(value) : null;
    } catch (error) {
      errorLog(`Failed to get storage item ${key}:`, error as Error);
      return null;
    }
  },

  async setItem<T>(key: string, value: T): Promise<void> {
    try {
      await AsyncStorage.setItem(key, JSON.stringify(value));
    } catch (error) {
      errorLog(`Failed to set storage item ${key}:`, error as Error);
    }
  },

  async removeItem(key: string): Promise<void> {
    try {
      await AsyncStorage.removeItem(key);
    } catch (error) {
      errorLog(`Failed to remove storage item ${key}:`, error as Error);
    }
  },
};

// Device info using Expo APIs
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
  // Optional: the error fallback omits it rather than hardcoding 'en-US'.
  locale?: string;
  carrier?: string;
  isEmulator: boolean;
}

// Cached device info to avoid repeated async calls (matches utils.ts pattern)
let cachedDeviceInfo: DeviceInfo | null = null;
let deviceInfoPromise: Promise<DeviceInfo> | null = null;

const fetchDeviceInfoInternal = async (): Promise<DeviceInfo> => {
  try {
    const deviceId = await getOrCreateDeviceId();

    return {
      deviceId,
      model: Device.modelName || Device.deviceName || 'Unknown',
      manufacturer: Device.manufacturer || (Platform.OS === 'ios' ? 'Apple' : 'Unknown'),
      osVersion: Device.osVersion || 'Unknown',
      appVersion: Application.nativeApplicationVersion || '1.0.0',
      buildNumber: Application.nativeBuildVersion || '1',
      bundleId: Application.applicationId || 'unknown.bundle.id',
      screenWidth: Dimensions.get('window').width,
      screenHeight: Dimensions.get('window').height,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      locale: Intl.DateTimeFormat().resolvedOptions().locale || 'en-US',
      carrier: undefined, // Not available in Expo managed workflow
      isEmulator: !Device.isDevice,
    };
  } catch (error) {
    errorLog('Error getting device info:', error as Error);
    let fallbackLocale: string | undefined;
    let fallbackTimezone = 'UTC';
    try {
      const opts = Intl.DateTimeFormat().resolvedOptions();
      // Real runtime locale (was hardcoded 'en-US', which fabricated country='US' on
      // every event and overrode the accurate country the server knows, for Meta CAPI matching).
      fallbackLocale = opts.locale || undefined;
      fallbackTimezone = opts.timeZone || 'UTC';
    } catch {
      // Leave locale undefined → country omitted, not fabricated.
    }
    return {
      deviceId: await getOrCreateDeviceId(),
      model: 'Unknown',
      manufacturer: Platform.OS === 'ios' ? 'Apple' : 'Unknown',
      osVersion: 'Unknown',
      appVersion: '1.0.0',
      buildNumber: '1',
      bundleId: 'unknown.bundle.id',
      screenWidth: Dimensions.get('window').width,
      screenHeight: Dimensions.get('window').height,
      timezone: fallbackTimezone,
      locale: fallbackLocale,
      isEmulator: true,
    };
  }
};

export const getDeviceInfo = async (): Promise<DeviceInfo> => {
  if (cachedDeviceInfo) return cachedDeviceInfo;
  if (deviceInfoPromise) return deviceInfoPromise;

  deviceInfoPromise = fetchDeviceInfoInternal();
  try {
    cachedDeviceInfo = await deviceInfoPromise;
    return cachedDeviceInfo;
  } finally {
    deviceInfoPromise = null;
  }
};

// Device ID management
const getOrCreateDeviceId = async (): Promise<string> => {
  try {
    let deviceId = await Storage.getItem<string>(STORAGE_KEYS.DEVICE_ID);
    
    if (!deviceId) {
      deviceId = generateUUID();
      await Storage.setItem(STORAGE_KEYS.DEVICE_ID, deviceId);
    }
    
    return deviceId;
  } catch (error) {
    errorLog('Error managing device ID:', error as Error);
    return generateUUID();
  }
};

// Visitor ID management
export const getOrCreateVisitorId = async (): Promise<string> => {
  try {
    let visitorId = await Storage.getItem<string>(STORAGE_KEYS.VISITOR_ID);

    if (!visitorId) {
      visitorId = generateUUID();
      await Storage.setItem(STORAGE_KEYS.VISITOR_ID, visitorId);
      debugLog('Created new visitor ID:', visitorId);
    }

    return visitorId;
  } catch (error) {
    errorLog('Error managing visitor ID:', error as Error);
    return generateUUID();
  }
};

// Anonymous ID management - persistent across app reinstalls
export const getOrCreateAnonymousId = async (): Promise<string> => {
  try {
    let anonymousId = await Storage.getItem<string>(STORAGE_KEYS.ANONYMOUS_ID);

    if (!anonymousId) {
      // Generate anonymous_id with anon_ prefix to match web SDK
      anonymousId = `anon_${generateUUID()}`;
      await Storage.setItem(STORAGE_KEYS.ANONYMOUS_ID, anonymousId);
      debugLog('Created new anonymous ID:', anonymousId);
    }

    return anonymousId;
  } catch (error) {
    errorLog('Error managing anonymous ID:', error as Error);
    return `anon_${generateUUID()}`;
  }
};

// Session management
export const getOrCreateSessionId = async (): Promise<string> => {
  try {
    const sessionTimeout = 30 * 60 * 1000; // 30 minutes
    const now = Date.now();

    // LAST_SESSION_TIME tracks the last ACTIVITY: refreshed on every reuse below AND by
    // touchSession() on every tracked event, so the 30-min idle window genuinely slides with
    // usage — matching the RN build (utils.ts). Before that change this function was the only writer
    // (init/foreground/reset), so a long continuous-foreground stretch left the stored time
    // stale and the "sliding window" didn't actually slide. SESSION_START is still written for
    // back-compat, but the timeout is anchored to last activity.
    const [sessionId, lastActivity] = await Promise.all([
      Storage.getItem<string>(STORAGE_KEYS.SESSION_ID),
      Storage.getItem<number>(STORAGE_KEYS.LAST_SESSION_TIME),
    ]);

    // Check if session is still valid (idle window from last activity)
    if (sessionId && lastActivity && (now - lastActivity) < sessionTimeout) {
      // Slide the window: refresh last-activity time on reuse.
      await Storage.setItem(STORAGE_KEYS.LAST_SESSION_TIME, now);
      return sessionId;
    }

    // Create new session
    const newSessionId = generateSessionId();
    await Promise.all([
      Storage.setItem(STORAGE_KEYS.SESSION_ID, newSessionId),
      Storage.setItem(STORAGE_KEYS.SESSION_START, now),
      Storage.setItem(STORAGE_KEYS.LAST_SESSION_TIME, now),
    ]);

    debugLog('Created new session:', newSessionId);
    return newSessionId;
  } catch (error) {
    errorLog('Error managing session ID:', error as Error);
    return generateSessionId();
  }
};

// throttle (see utils.ts). Refresh LAST_SESSION_TIME on real event activity so the idle
// window actually slides during continuous foreground use — getOrCreateSessionId (init/foreground/
// reset) was the only writer, so a long active stretch left the stored activity time stale and the
// next background→foreground rotated the session id mid-use. One write per 60s; best-effort.
let lastSessionTouchAt = 0;

export const touchSession = async (): Promise<void> => {
  const now = Date.now();
  if (now - lastSessionTouchAt < 60_000) return;
  lastSessionTouchAt = now;
  try {
    await Storage.setItem(STORAGE_KEYS.LAST_SESSION_TIME, now);
  } catch {
    /* best-effort */
  }
};

/**
 * Rotate the persistent anonymous ID (logout). See utils.ts for the full rationale —
 * prevents two users sharing one anon id in the identity graph.
 */
export const rotateAnonymousId = async (anonymousId = `anon_${generateUUID()}`): Promise<string> => {
  try {
    await Storage.setItem(STORAGE_KEYS.ANONYMOUS_ID, anonymousId);
  } catch (error) {
    errorLog('Error rotating anonymous ID:', error as Error);
  }
  return anonymousId;
};

/**
 * Rotate the persistent visitor ID (logout) — see utils.ts for the full rationale:
 * visitorId rides every event, so keeping it stitches the next user to the previous
 * user's history). JSON-encoded via Storage to match THIS file's getOrCreateVisitorId.
 */
export const rotateVisitorId = async (visitorId = generateUUID()): Promise<string> => {
  try {
    await Storage.setItem(STORAGE_KEYS.VISITOR_ID, visitorId);
  } catch (error) {
    errorLog('Error rotating visitor ID:', error as Error);
  }
  return visitorId;
};

/**
 * Force a brand-new session — clear stored session id + timestamps so the next
 * getOrCreateSessionId() creates (not resumes) one. Used by reset().
 */
export const clearSession = async (): Promise<void> => {
  try {
    await Promise.all([
      Storage.removeItem(STORAGE_KEYS.SESSION_ID),
      Storage.removeItem(STORAGE_KEYS.SESSION_START),
      Storage.removeItem(STORAGE_KEYS.LAST_SESSION_TIME),
    ]);
  } catch (error) {
    errorLog('Error clearing session:', error as Error);
  }
};

/** Store a new session id (logout); getOrCreateSessionId() then resumes that session. */
export const rotateSessionId = async (sessionId = generateSessionId()): Promise<string> => {
  const now = Date.now();
  await Promise.all([
    Storage.setItem(STORAGE_KEYS.SESSION_ID, sessionId),
    Storage.setItem(STORAGE_KEYS.SESSION_START, now),
    Storage.setItem(STORAGE_KEYS.LAST_SESSION_TIME, now),
  ]);
  return sessionId;
};

// Device context creation using Expo APIs
export const createDeviceContext = async () => {
  try {
    const deviceInfo = await getDeviceInfo();
    
    return {
      deviceId: deviceInfo.deviceId,
      deviceInfo: {
        model: deviceInfo.model,
        manufacturer: deviceInfo.manufacturer,
        osVersion: deviceInfo.osVersion,
        screenSize: `${deviceInfo.screenWidth}x${deviceInfo.screenHeight}`,
        timezone: deviceInfo.timezone,
        locale: deviceInfo.locale,
        carrier: deviceInfo.carrier,
        isEmulator: deviceInfo.isEmulator,
      },
    };
  } catch (error) {
    errorLog('Error creating device context:', error as Error);
    const deviceInfo = await getDeviceInfo();
    return {
      deviceId: deviceInfo.deviceId,
      deviceInfo: {
        model: deviceInfo.model,
        manufacturer: deviceInfo.manufacturer,
        osVersion: deviceInfo.osVersion,
        screenSize: '0x0',
        timezone: deviceInfo.timezone,
        locale: deviceInfo.locale,
        isEmulator: deviceInfo.isEmulator,
      },
    };
  }
};

// IDFA/GAID collection has been removed for privacy compliance
// Modern attribution tracking relies on privacy-safe methods:

// Cached network type to avoid per-event native bridge calls
let cachedNetworkType = 'unknown';
let networkTypeLastFetched = 0;
const NETWORK_TYPE_CACHE_MS = 30000; // Refresh every 30s

// Network type detection using Expo Network — cached to avoid per-event async calls
export const getNetworkType = (): string => {
  // Trigger background refresh if stale, but always return cached value synchronously
  const now = Date.now();
  if (now - networkTypeLastFetched > NETWORK_TYPE_CACHE_MS) {
    networkTypeLastFetched = now;
    refreshNetworkType();
  }
  return cachedNetworkType;
};

const refreshNetworkType = async (): Promise<void> => {
  try {
    const networkState = await Network.getNetworkStateAsync();

    if (!networkState.isConnected) {
      cachedNetworkType = 'none';
      return;
    }

    switch (networkState.type) {
      case Network.NetworkStateType.WIFI:
        cachedNetworkType = 'wifi';
        break;
      case Network.NetworkStateType.CELLULAR:
        cachedNetworkType = 'cellular';
        break;
      case Network.NetworkStateType.ETHERNET:
        cachedNetworkType = 'ethernet';
        break;
      case Network.NetworkStateType.BLUETOOTH:
        cachedNetworkType = 'bluetooth';
        break;
      default:
        cachedNetworkType = 'unknown';
    }
  } catch (error) {
    debugLog('Error getting network type:', error);
  }
};

// Event validation
// Fleet charset (matches iOS + the bare build): alphanumerics + _ - . and $ (system
// events like $identify), max 100 chars. Spaces are normalized to underscores below rather than
// dropping the event — Expo used to silently drop track('Order Completed') while bare accepted it.
const EVENT_NAME_PATTERN = /^[\p{L}\p{N}_.$-]+$/u;

export const normalizeEventName = (eventName: string): string => {
  if (typeof eventName !== 'string') return eventName;
  // Map any run of out-of-charset chars (spaces, ':', '/', emoji, …) to a single '_', so a
  // previously-valid name like 'checkout:step_1' or 'Order Completed' is RECORDED, not dropped by
  // validateEventName on upgrade. Unicode letters/numbers ARE in the charset ('購入完了' passes
  // through unchanged), matching iOS's Unicode alphanumerics.
  const normalized = eventName.trim().replace(/[^\p{L}\p{N}_.$-]+/gu, '_');
  if (normalized !== eventName) {
    console.warn(`[Datalyr] Event name "${eventName}" normalized to "${normalized}".`);
  }
  return normalized;
};

export const validateEventName = (eventName: string): boolean => {
  return typeof eventName === 'string'
    && eventName.length > 0
    && eventName.length <= 100
    && EVENT_NAME_PATTERN.test(eventName);
};

export const validateEventData = (eventData?: Record<string, any>): boolean => {
  if (!eventData) {
    return true;
  }
  
  if (typeof eventData !== 'object' || Array.isArray(eventData)) {
    return false;
  }
  
  try {
    // Check if data can be serialized
    JSON.stringify(eventData);
    return true;
  } catch {
    return false;
  }
};

// Install detection
export const isFirstLaunch = async (): Promise<boolean> => {
  try {
    const installTime = await Storage.getItem<string>(STORAGE_KEYS.INSTALL_TIME);
    
    if (!installTime) {
      // First launch - record install time
      await Storage.setItem(STORAGE_KEYS.INSTALL_TIME, new Date().toISOString());
      return true;
    }
    
    return false;
  } catch (error) {
    errorLog('Error checking first launch:', error as Error);
    return false;
  }
};

// App version tracking
export const checkAppVersion = async (): Promise<{ isUpdate: boolean; previousVersion?: string; currentVersion: string }> => {
  try {
    const currentVersion = Application.nativeApplicationVersion || '1.0.0';
    const currentBuild = Application.nativeBuildVersion || '1';
    const versionString = `${currentVersion}-${currentBuild}`;
    
    const lastVersion = await Storage.getItem<string>(STORAGE_KEYS.LAST_APP_VERSION);
    
    if (lastVersion && lastVersion !== versionString) {
      await Storage.setItem(STORAGE_KEYS.LAST_APP_VERSION, versionString);
      return {
        isUpdate: true,
        previousVersion: lastVersion,
        currentVersion: versionString,
      };
    }
    
    if (!lastVersion) {
      await Storage.setItem(STORAGE_KEYS.LAST_APP_VERSION, versionString);
    }
    
    return {
      isUpdate: false,
      currentVersion: versionString,
    };
  } catch (error) {
    errorLog('Error checking app version:', error as Error);
    return {
      isUpdate: false,
      currentVersion: '1.0.0-1',
    };
  }
}; 