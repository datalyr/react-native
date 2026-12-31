/**
 * Apple Search Ads Attribution Integration
 * Uses AdServices framework (iOS 14.3+) to capture attribution from App Store search ads
 */

import { Platform } from 'react-native';
import { AppleSearchAdsNativeBridge, AppleSearchAdsAttribution, isNativeModuleAvailable } from '../native/DatalyrNativeBridge';

/**
 * Apple can answer 404 in the first seconds after the token was made, which is a first launch,
 * and asks to try up to three times, 5 seconds apart. Every other failure waits for the next
 * launch.
 */
export const ASA_MAX_TRIES = 3;
export const ASA_RETRY_DELAY_MS = 5000;

/**
 * Apple Search Ads Integration class
 * Fetches attribution data for users who installed via Apple Search Ads
 */
export class AppleSearchAdsIntegration {
  private attributionData: AppleSearchAdsAttribution | null = null;
  private fetched: boolean = false;
  private available: boolean = false;
  private debug: boolean = false;
  /** The HTTP error of the last try, when Apple answered with one. */
  private failedStatus: number | undefined;
  private run = 0;

  /**
   * Initialize and fetch Apple Search Ads attribution. Waits for the first try only; the tries
   * after a 404 run in the background. `onAnswer` is called once Apple has answered.
   */
  async initialize(debug: boolean = false, onAnswer?: () => void): Promise<void> {
    this.debug = debug;
    const run = ++this.run;

    // Only available on iOS via native module
    if (Platform.OS !== 'ios') {
      this.log('Apple Search Ads only available on iOS');
      return;
    }

    this.available = isNativeModuleAvailable();

    if (!this.available) {
      this.log('Apple Search Ads native module not available');
      return;
    }

    // Automatically fetch attribution on init
    await this.fetchAttribution();
    if (this.fetched) onAnswer?.();
    else if (this.failedStatus === 404) void this.tryAgain(run, onAnswer);
  }

  private async tryAgain(run: number, onAnswer?: () => void): Promise<void> {
    for (let tries = 1; tries < ASA_MAX_TRIES && !this.fetched && this.failedStatus === 404; tries++) {
      this.log('Apple has no answer yet (404); trying again in 5 seconds');
      await new Promise<void>((resolve) => { setTimeout(resolve, ASA_RETRY_DELAY_MS); });
      if (run !== this.run) return; // initialized again meanwhile
      await this.fetchAttribution();
    }
    if (this.fetched) onAnswer?.();
  }

  /**
   * Fetch attribution data from Apple's AdServices API
   * Call this during app initialization. A failure is not an answer: the next call asks again.
   */
  async fetchAttribution(): Promise<AppleSearchAdsAttribution | null> {
    if (!this.available) {
      return null;
    }

    // Only fetch once
    if (this.fetched) {
      return this.attributionData;
    }

    try {
      const answer = await AppleSearchAdsNativeBridge.getAttribution();
      this.failedStatus = answer?.http_status;
      if (!answer || this.failedStatus !== undefined) {
        this.log('Apple Search Ads gave no answer', { status: this.failedStatus });
        return null;
      }
      this.attributionData = answer;
      this.fetched = true;

      if (this.attributionData?.attribution) {
        this.log('Apple Search Ads attribution found:', {
          campaignId: this.attributionData.campaignId,
          campaignName: this.attributionData.campaignName,
          adGroupId: this.attributionData.adGroupId,
          keyword: this.attributionData.keyword,
        });
      } else {
        this.log('No Apple Search Ads attribution (user did not come from search ad)');
      }

      return this.attributionData;
    } catch (error) {
      this.failedStatus = undefined;
      this.logError('Failed to fetch Apple Search Ads attribution:', error);
      return null;
    }
  }

  /**
   * Get cached attribution data
   */
  getAttributionData(): AppleSearchAdsAttribution | null {
    return this.attributionData;
  }

  /**
   * Check if user came from Apple Search Ads
   */
  hasAttribution(): boolean {
    return this.attributionData?.attribution === true;
  }

  /**
   * Check if Apple Search Ads is available (iOS 14.3+)
   */
  isAvailable(): boolean {
    return this.available;
  }

  /**
   * Whether Apple has answered, with or without an ad
   */
  hasFetched(): boolean {
    return this.fetched;
  }

  private log(message: string, data?: any): void {
    if (this.debug) {
      console.log(`[Datalyr/AppleSearchAds] ${message}`, data || '');
    }
  }

  private logError(message: string, error: any): void {
    console.error(`[Datalyr/AppleSearchAds] ${message}`, error);
  }
}

// Export singleton instance
export const appleSearchAdsIntegration = new AppleSearchAdsIntegration();
