/**
 * Google Play Install Referrer Integration
 *
 * Provides Android install attribution via the Google Play Install Referrer API.
 * This captures UTM parameters and click IDs passed through Google Play Store.
 *
 * How it works:
 * 1. User clicks ad/link with UTM parameters
 * 2. Google Play Store stores the referrer URL
 * 3. On first app launch, SDK retrieves the referrer; after an error it asks twice more
 * 4. Attribution data (utm_source, utm_medium, gclid, etc.) is extracted
 * 5. The answer is stored, and later launches read it from there, until 90 days after the
 *    install or until a signed-in user logs out
 *
 * Requirements:
 * - Android only (returns null on iOS)
 * - Requires Google Play Install Referrer Library in build.gradle:
 *   implementation 'com.android.installreferrer:installreferrer:2.2'
 *
 * Attribution data captured:
 * - referrer_url: Full referrer URL from Play Store
 * - referrer_click_timestamp: When the referrer link was clicked
 * - install_begin_timestamp: When the install began
 * - gclid: Google Ads click ID (standard)
 * - gbraid: Google Ads privacy-safe click ID (iOS App campaigns)
 * - wbraid: Google Ads privacy-safe click ID (Web-to-App campaigns)
 * - utm_source, utm_medium, utm_campaign, etc.
 */

import { Platform, NativeModules } from 'react-native';
import { debugLog, errorLog, parseQueryString, Storage, STORAGE_KEYS } from '../utils';
import { attributionManager } from '../attribution';

/** Google Play itself keeps the answer this long. */
const PLAY_REFERRER_MAX_AGE_MS = 90 * 24 * 3600 * 1000;

/** The waits before the second and the third try: about 2 and 6 seconds after the first. */
export const PLAY_REFERRER_RETRY_DELAYS_MS = [2000, 4000];

// Rejection codes of the native module that another try cannot help. Any other failure is an
// error, and so is a plain null: native code of 1.11.0 and older gives no reason.
const NO_RETRY_CODES = ['PLAY_REFERRER_NOT_AVAILABLE', 'PLAY_REFERRER_NO_ANSWER'];

export interface PlayInstallReferrer {
  // Raw referrer URL from Play Store
  referrerUrl: string;
  // Timestamp when the referrer link was clicked (ms)
  referrerClickTimestamp: number;
  // Timestamp when the install began (ms)
  installBeginTimestamp: number;
  // Timestamp when install was completed (ms)
  installCompleteTimestamp?: number;
  // Google Ads click ID
  gclid?: string;
  // Google Ads privacy-safe click IDs (iOS App campaigns)
  gbraid?: string;
  // Google Ads privacy-safe click IDs (Web-to-App campaigns)
  wbraid?: string;
  // UTM Parameters
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmTerm?: string;
  utmContent?: string;
  // Additional parameters
  [key: string]: any;
}

interface PlayInstallReferrerModule {
  getInstallReferrer(): Promise<PlayInstallReferrer | null>;
  isAvailable(): Promise<boolean>;
}

const { DatalyrPlayInstallReferrer } = NativeModules as {
  DatalyrPlayInstallReferrer?: PlayInstallReferrerModule;
};

/**
 * Google Play Install Referrer Integration
 *
 * Retrieves install attribution data from Google Play Store.
 * Only available on Android.
 */
class PlayInstallReferrerIntegration {
  private referrerData: PlayInstallReferrer | null = null;
  private run = 0;
  private retired = false;

  /**
   * Check if Play Install Referrer is available
   */
  isAvailable(): boolean {
    return Platform.OS === 'android' && !!DatalyrPlayInstallReferrer;
  }

  /**
   * Load the stored answer, or ask Google Play. Waits for the first try only; the tries after an
   * error run in the background. `onAnswer` is called once Google Play has answered.
   */
  async initialize(onAnswer?: () => void): Promise<void> {
    if (!this.isAvailable()) {
      debugLog('[PlayInstallReferrer] Not available (iOS or native module missing)');
      return;
    }

    const run = ++this.run;
    const [stored, retired] = await Promise.all([
      Storage.getItem<PlayInstallReferrer>(STORAGE_KEYS.PLAY_REFERRER),
      Storage.getItem<boolean>(STORAGE_KEYS.PLAY_REFERRER_RETIRED),
    ]);
    this.retired ||= retired === true;
    this.referrerData ??= stored;
    // Once retired, only an app_install that is still to be sent needs the answer.
    if (this.referrerData || (this.retired && !attributionManager.isInstall())) return;

    if (await this.ask(onAnswer)) void this.askAgain(run, onAnswer);
  }

  private async askAgain(run: number, onAnswer?: () => void): Promise<void> {
    for (const delay of PLAY_REFERRER_RETRY_DELAYS_MS) {
      await new Promise<void>((resolve) => { setTimeout(resolve, delay); });
      if (run !== this.run || this.referrerData || this.retired) return;
      if (!(await this.ask(onAnswer))) return;
    }
  }

  /** One try. True when it is worth another. */
  private async ask(onAnswer?: () => void): Promise<boolean> {
    const { referrer, retry } = await this.fetchOnce();
    if (!referrer) return retry;
    if (this.referrerData) return false; // the first answer stays

    this.referrerData = { ...referrer, storedAt: Date.now() };
    // An empty referrer says nothing worth keeping: asked again on the next launch.
    if (referrer.referrerUrl && !this.retired) await Storage.setItem(STORAGE_KEYS.PLAY_REFERRER, this.referrerData);
    debugLog('[PlayInstallReferrer] Install referrer fetched:', {
      utmSource: referrer.utmSource,
      utmMedium: referrer.utmMedium,
      hasGclid: !!referrer.gclid,
      hasGbraid: !!referrer.gbraid,
      hasWbraid: !!referrer.wbraid,
    });
    onAnswer?.();
    return false;
  }

  /**
   * Fetch install referrer from Play Store. Null when there is no answer.
   */
  async fetchInstallReferrer(): Promise<PlayInstallReferrer | null> {
    if (!this.isAvailable()) {
      return null;
    }
    return (await this.fetchOnce()).referrer;
  }

  private async fetchOnce(): Promise<{ referrer: PlayInstallReferrer | null; retry: boolean }> {
    try {
      const referrer = await DatalyrPlayInstallReferrer!.getInstallReferrer();

      // Without a URL the native code failed half-way.
      if (typeof referrer?.referrerUrl !== 'string') {
        return { referrer: null, retry: true };
      }

      // Parse UTM parameters from referrer URL
      const parsed = this.parseReferrerUrl(referrer.referrerUrl);

      return { referrer: { ...referrer, ...parsed }, retry: false };
    } catch (error) {
      errorLog('[PlayInstallReferrer] Error fetching referrer:', error as Error);
      return { referrer: null, retry: !NO_RETRY_CODES.includes((error as { code?: string } | null)?.code ?? '') };
    }
  }

  /**
   * Parse referrer URL to extract UTM parameters and click IDs
   */
  private parseReferrerUrl(referrerUrl: string): Partial<PlayInstallReferrer> {
    const params: Partial<PlayInstallReferrer> = {};

    if (!referrerUrl) return params;

    try {
      // Parse the RAW referrer directly. Play Install Referrer already returns a query
      // string whose VALUES are percent-encoded (e.g. `utm_campaign=Summer%26Sale`), and
      // the shared parser decodeURIComponent's per component — so encoded '&'/'=' survive
      // and a stray '%' only loses that one value. The old code decodeURIComponent'd the
      // WHOLE string first, which corrupted such values and threw URIError (losing ALL
      // params) on a malformed '%'. It also avoids RN's throwing URLSearchParams stub.
      let parsed = parseQueryString(referrerUrl);

      // Genuinely double-encoded single-key case some stores produce: the parser yields
      // one key whose value is itself a query string. Decode once more and re-parse.
      const keys = Object.keys(parsed);
      if (keys.length === 1 && /[=&]/.test(parsed[keys[0]] || '')) {
        try {
          const reparsed = parseQueryString(decodeURIComponent(referrerUrl));
          if (Object.keys(reparsed).length > 1) {
            parsed = reparsed;
          }
        } catch {
          // Keep the first parse if the whole-string decode throws.
        }
      }

      // Extract UTM parameters (parser lower-cases keys)
      params.utmSource = parsed['utm_source'] || undefined;
      params.utmMedium = parsed['utm_medium'] || undefined;
      params.utmCampaign = parsed['utm_campaign'] || undefined;
      params.utmTerm = parsed['utm_term'] || undefined;
      params.utmContent = parsed['utm_content'] || undefined;

      // Extract click IDs (gclid, gbraid, wbraid)
      params.gclid = parsed['gclid'] || undefined;
      params.gbraid = parsed['gbraid'] || undefined;
      params.wbraid = parsed['wbraid'] || undefined;

      // Store any additional parameters
      const knownParams = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'gclid', 'gbraid', 'wbraid'];
      for (const [key, value] of Object.entries(parsed)) {
        if (!knownParams.includes(key) && !key.startsWith('utm_')) {
          params[key] = value;
        }
      }

      debugLog('[PlayInstallReferrer] Parsed referrer URL:', params);
    } catch (error) {
      errorLog('[PlayInstallReferrer] Error parsing referrer URL:', error as Error);
    }

    return params;
  }

  /** Whether Google Play has answered, in this launch or an earlier one */
  hasAnswered(): boolean {
    return this.referrerData !== null;
  }

  /**
   * A signed-in user logged out: the answer was about them. From now on only an app_install
   * that is still to be sent uses it, and Google Play is not asked for the next user.
   */
  async retire(): Promise<void> {
    if (!this.isAvailable()) return;
    this.retired = true;
    await Promise.all([
      Storage.setItem(STORAGE_KEYS.PLAY_REFERRER_RETIRED, true),
      Storage.removeItem(STORAGE_KEYS.PLAY_REFERRER),
    ]);
  }

  private isCurrent(): boolean {
    if (!this.referrerData || this.retired) return false;
    const since = attributionManager.installTimeMsValue() ?? this.referrerData.storedAt;
    return typeof since !== 'number' || Date.now() - since < PLAY_REFERRER_MAX_AGE_MS;
  }

  /**
   * Get cached install referrer data. Null 90 days after the install, and once a signed-in user
   * has logged out.
   */
  getReferrerData(): PlayInstallReferrer | null {
    return this.isCurrent() ? this.referrerData : null;
  }

  /**
   * Get attribution data in standard format; empty when getReferrerData() is null
   */
  getAttributionData(): Record<string, any> {
    return this.isCurrent() ? this.getInstallAttributionData() : {};
  }

  /** The same for the install events, which carry the answer whatever its age. */
  getInstallAttributionData(): Record<string, any> {
    if (!this.referrerData) return {};

    const data: Record<string, any> = {
      // Install referrer specific
      install_referrer_url: this.referrerData.referrerUrl,
      referrer_click_timestamp: this.referrerData.referrerClickTimestamp,
      install_begin_timestamp: this.referrerData.installBeginTimestamp,

      // Google Ads click IDs (gclid is standard, gbraid/wbraid are privacy-safe alternatives)
      gclid: this.referrerData.gclid,
      gbraid: this.referrerData.gbraid,
      wbraid: this.referrerData.wbraid,

      // UTM parameters
      utm_source: this.referrerData.utmSource,
      utm_medium: this.referrerData.utmMedium,
      utm_campaign: this.referrerData.utmCampaign,
      utm_term: this.referrerData.utmTerm,
      utm_content: this.referrerData.utmContent,

      // Source indicators
      attribution_source: 'play_install_referrer',
    };

    // Datalyr edge-redirect referrer payload. appendPlayReferrer packs
    // dl_click_id/dl_click_id_type plus the ad ENTITY ids alongside the UTMs,
    // and parseReferrerUrl keeps them on referrerData — but this fixed-shape
    // return dropped them, so the ONE deterministic Android bridge delivered
    // names and Google ids while the Meta/TikTok click id and every ad entity
    // id died right here. Added conditionally: an absent key must stay absent,
    // because this object is spread into event payloads AFTER persisted
    // attribution, and an explicit `undefined` would erase a value the deep
    // link or web bridge already recovered.
    //
    // clickId/clickIdType use the same wire shape the web SDK sends — ingest's
    // transformClickIdToPlatformFields maps them back onto the platform param
    // (fbclid/ttclid/...), so a Meta-ad Android install carries its click id
    // deterministically instead of waiting on the probabilistic IP bridge.
    if (this.referrerData['dl_click_id']) {
      data.clickId = this.referrerData['dl_click_id'];
      data.clickIdType = this.referrerData['dl_click_id_type'];
    }
    for (const key of ['campaign_id', 'adset_id', 'ad_id', 'placement', 'site_source_name']) {
      if (this.referrerData[key]) data[key] = this.referrerData[key];
    }

    // The same holds for every field above: no key without a value.
    for (const key of Object.keys(data)) {
      if (data[key] === undefined) delete data[key];
    }
    return data;
  }
}

export const playInstallReferrerIntegration = new PlayInstallReferrerIntegration();
