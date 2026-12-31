// The Apple Search Ads integration — fetch at init, up to three tries when Apple answers 404,
// cache, degrade to null when the native module is missing or the lookup fails, and the asa_*
// fields on events and on `$asa_attribution`.

/** Load the integration with a fake DatalyrNative module (or none), in a fresh registry. */
const loadIntegration = (opts: { native?: any; os?: string }) => {
  let mod: any;
  jest.isolateModules(() => {
    jest.doMock('expo-modules-core', () => ({
      requireNativeModule: (name: string) => {
        if (name === 'DatalyrNative' && opts.native) return opts.native;
        throw new Error('native module unavailable (test)');
      },
    }));
    if (opts.os) {
      const rn = jest.requireActual('../test-mocks/react-native.js');
      jest.doMock('react-native', () => ({
        ...rn,
        NativeModules: { DatalyrNative: opts.native },
        Platform: { ...rn.Platform, OS: opts.os },
      }));
    }
    mod = require('../src/integrations/apple-search-ads-integration');
  });
  jest.dontMock('expo-modules-core');
  jest.dontMock('react-native');
  return mod.appleSearchAdsIntegration;
};

const ASA = {
  attribution: true,
  orgId: 1, orgName: 'Org',
  campaignId: 100, campaignName: 'Brand',
  adGroupId: 200, adGroupName: 'Exact',
  keywordId: 300, keyword: 'habit tracker',
  clickDate: '2026-11-01T00:00:00Z', conversionType: 'Download', countryOrRegion: 'US',
};

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('Apple Search Ads integration', () => {
  it('fetches attribution at initialize and caches it', async () => {
    const native = { getAppleSearchAdsAttribution: jest.fn().mockResolvedValue(ASA) };
    const asa = loadIntegration({ native });
    await asa.initialize();
    expect(asa.isAvailable()).toBe(true);
    expect(asa.hasFetched()).toBe(true);
    expect(asa.hasAttribution()).toBe(true);
    expect(asa.getAttributionData()).toEqual(ASA);

    expect(await asa.fetchAttribution()).toEqual(ASA);
    expect(native.getAppleSearchAdsAttribution).toHaveBeenCalledTimes(1);
  });

  it('reports no attribution for a user who did not come from a search ad', async () => {
    const native = { getAppleSearchAdsAttribution: jest.fn().mockResolvedValue({ attribution: false }) };
    const asa = loadIntegration({ native });
    await asa.initialize();
    expect(asa.hasAttribution()).toBe(false);
    expect(asa.hasFetched()).toBe(true);
  });

  describe('without an answer', () => {
    beforeEach(() => { jest.useFakeTimers(); });
    afterEach(() => { jest.useRealTimers(); });
    const notFound = { attribution: false, http_status: 404 };

    it.each([
      ['a request that failed', jest.fn(async () => { throw new Error('network'); })],
      ['no status (older native code)', jest.fn(async () => null)],
      ['a 400', jest.fn(async () => ({ attribution: false, http_status: 400 }))],
      ['a 500', jest.fn(async () => ({ attribution: false, http_status: 500 }))],
    ])('%s: null, not fetched, no retry', async (_, getAppleSearchAdsAttribution) => {
      const asa = loadIntegration({ native: { getAppleSearchAdsAttribution } });
      const onAnswer = jest.fn();
      await asa.initialize(false, onAnswer);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(asa.getAttributionData()).toBeNull();
      expect(asa.hasFetched()).toBe(false);
      expect(getAppleSearchAdsAttribution).toHaveBeenCalledTimes(1);
      expect(onAnswer).not.toHaveBeenCalled();
    });

    it('404, 404, then an ad: three tries 5 seconds apart, and initialize() waits for the first only', async () => {
      const native = {
        getAppleSearchAdsAttribution: jest.fn().mockResolvedValueOnce(notFound).mockResolvedValueOnce(notFound).mockResolvedValue(ASA),
      };
      const asa = loadIntegration({ native });
      const onAnswer = jest.fn();
      await asa.initialize(false, onAnswer);
      expect(asa.hasFetched()).toBe(false);
      await jest.advanceTimersByTimeAsync(5000);
      expect(native.getAppleSearchAdsAttribution).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(5000);
      expect(asa.getAttributionData()).toEqual(ASA);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(native.getAppleSearchAdsAttribution).toHaveBeenCalledTimes(3);
      expect(onAnswer).toHaveBeenCalledTimes(1);
    });

    it('always 404: three tries, then not before the next launch', async () => {
      const native = { getAppleSearchAdsAttribution: jest.fn().mockResolvedValue(notFound) };
      const asa = loadIntegration({ native });
      await asa.initialize();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(native.getAppleSearchAdsAttribution).toHaveBeenCalledTimes(3);
      expect(asa.hasFetched()).toBe(false);
      expect(asa.getAttributionData()).toBeNull();
    });
  });

  it('is unavailable without the native module', async () => {
    const asa = loadIntegration({});
    await asa.initialize();
    expect(asa.isAvailable()).toBe(false);
    expect(await asa.fetchAttribution()).toBeNull();
    expect(asa.getAttributionData()).toBeNull();
  });

  it('does nothing on Android', async () => {
    const native = { getAppleSearchAdsAttribution: jest.fn().mockResolvedValue(ASA) };
    const asa = loadIntegration({ native, os: 'android' });
    await asa.initialize();
    expect(asa.isAvailable()).toBe(false);
    expect(native.getAppleSearchAdsAttribution).not.toHaveBeenCalled();
  });
});

describe('asa_* fields on events', () => {
  // These use the shared module registry: the SDK reads the integration singleton.
  /* eslint-disable @typescript-eslint/no-var-requires */
  const { DatalyrSDK } = require('../src/datalyr-sdk');
  const { appleSearchAdsIntegration } = require('../src/integrations/apple-search-ads-integration');
  /* eslint-enable @typescript-eslint/no-var-requires */

  const payloadFor = async (attribution: any) => {
    (globalThis as any).fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });
    const sdk = new DatalyrSDK();
    await sdk.initialize({
      apiKey: 'dk_test', flushInterval: 999999, enableAutoEvents: false,
      enableWebToAppAttribution: false,
    });
    (appleSearchAdsIntegration as any).attributionData = attribution;
    return (await (sdk as any).createEventPayload('purchase', { value: 1 })).eventData;
  };

  afterEach(() => {
    (appleSearchAdsIntegration as any).attributionData = null;
  });

  it('adds the campaign, ad group and keyword when the install came from a search ad', async () => {
    const data = await payloadFor(ASA);
    expect(data.asa_attribution).toBe(true);
    expect(data.asa_campaign_id).toBe(100);
    expect(data.asa_campaign_name).toBe('Brand');
    expect(data.asa_adgroup_id).toBe(200);
    expect(data.asa_keyword).toBe('habit tracker');
    expect(data.asa_country_or_region).toBe('US');
  });

  it('adds no asa_* fields otherwise', async () => {
    const data = await payloadFor({ attribution: false });
    expect(Object.keys(data).filter((k) => k.startsWith('asa_'))).toEqual([]);
  });
});

describe('$asa_attribution after app_install', () => {
  /** One launch of the SDK in a fresh registry; storage (`disk`) is kept between launches. */
  const launchApp = (disk: Map<string, string>, getAppleSearchAdsAttribution: jest.Mock) => {
    const sent: any[] = [];
    let sdk: any;
    jest.isolateModules(() => {
      jest.doMock('expo-modules-core', () => ({
        requireNativeModule: (name: string) => {
          if (name !== 'DatalyrNative') throw new Error('native module unavailable (test)');
          return { getAppleSearchAdsAttribution, getAdvertiserInfo: async () => ({ att_status: 0 }) };
        },
      }));
      const store = require('@react-native-async-storage/async-storage').__store;
      disk.forEach((value, key) => store.set(key, value));
      sdk = new (require('../src/datalyr-sdk').DatalyrSDK)();
      sdk.disk = store;
    });
    jest.dontMock('expo-modules-core');
    (globalThis as any).fetch = async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      if (body.event) sent.push(body);
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ found: false, reason: 'no_web_traffic' }) };
    };
    void sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false });
    return { sdk, sent, named: (name: string) => sent.filter((e) => e.event === name) };
  };
  const notFound = { attribution: false, http_status: 404 };

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('404, 404, then an ad: app_install does not wait, one event follows, none on the next launch', async () => {
    const native = jest.fn().mockResolvedValueOnce(notFound).mockResolvedValueOnce(notFound).mockResolvedValue(ASA);
    const first = launchApp(new Map(), native);
    await jest.advanceTimersByTimeAsync(1000);
    expect(first.named('app_install')).toHaveLength(1);
    expect(first.named('app_install')[0].properties.asa_attribution).toBeUndefined();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(first.named('$asa_attribution')).toHaveLength(1);
    expect(first.named('$asa_attribution')[0].properties).toMatchObject({ asa_attribution: true, asa_campaign_id: 100, asa_keyword: 'habit tracker' });

    const second = launchApp(first.sdk.disk, native);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(second.named('$asa_attribution')).toHaveLength(0);
  });

  it('the app was closed before Apple answered: the next launch sends it, once', async () => {
    const first = launchApp(new Map(), jest.fn().mockResolvedValue(notFound));
    await jest.advanceTimersByTimeAsync(1000);
    const second = launchApp(first.sdk.disk, jest.fn().mockResolvedValue(ASA));
    await jest.advanceTimersByTimeAsync(60_000);
    expect(second.named('$asa_attribution')).toHaveLength(1);
    const third = launchApp(second.sdk.disk, jest.fn().mockResolvedValue(ASA));
    await jest.advanceTimersByTimeAsync(60_000);
    expect(third.named('$asa_attribution')).toHaveLength(0);
  });

  it.each([['an ad at once', ASA], ['no ad', { attribution: false }]])('%s: app_install says it, no other event', async (_, answer) => {
    const { named } = launchApp(new Map(), jest.fn().mockResolvedValue(answer));
    await jest.advanceTimersByTimeAsync(60_000);
    expect(named('app_install')[0].properties.asa_campaign_id).toBe((answer as any).campaignId);
    expect(named('$asa_attribution')).toHaveLength(0);
  });

  it('404, then no ad: no event', async () => {
    const { named } = launchApp(new Map(), jest.fn().mockResolvedValueOnce(notFound).mockResolvedValue({ attribution: false }));
    await jest.advanceTimersByTimeAsync(60_000);
    expect(named('$asa_attribution')).toHaveLength(0);
  });

  it('not after destroy()', async () => {
    const { sdk, named } = launchApp(new Map(), jest.fn().mockResolvedValueOnce(notFound).mockResolvedValue(ASA));
    await jest.advanceTimersByTimeAsync(1000);
    sdk.destroy();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(named('$asa_attribution')).toHaveLength(0);
  });

  describe('reset() before Apple answered', () => {
    const lateAd = () => jest.fn().mockResolvedValueOnce(notFound).mockResolvedValue(ASA);
    const owed = (disk: Map<string, string>) => disk.has('@datalyr/asa_follow_up_owed');

    it('a signed-in user left: not sent for the next one', async () => {
      const { sdk, named } = launchApp(new Map(), lateAd());
      await jest.advanceTimersByTimeAsync(1000);
      await sdk.identify('user_a');
      expect(owed(sdk.disk)).toBe(true);
      void sdk.reset();
      void sdk.identify('user_b');
      await jest.advanceTimersByTimeAsync(60_000);
      expect(named('$asa_attribution')).toHaveLength(0);
      expect(owed(sdk.disk)).toBe(false);
    });

    it('a signed-in user left: not sent on the next launch either', async () => {
      const first = launchApp(new Map(), jest.fn().mockResolvedValue(notFound));
      await jest.advanceTimersByTimeAsync(1000);
      await first.sdk.identify('user_a');
      await first.sdk.reset();
      const second = launchApp(first.sdk.disk, jest.fn().mockResolvedValue(ASA));
      await jest.advanceTimersByTimeAsync(60_000);
      expect(second.named('$asa_attribution')).toHaveLength(0);
    });

    it('a user stored by the last launch leaves before start-up has loaded them: not sent', async () => {
      const first = launchApp(new Map(), jest.fn().mockResolvedValue(notFound));
      await jest.advanceTimersByTimeAsync(1000);
      await first.sdk.identify('user_a');
      await jest.advanceTimersByTimeAsync(1000);
      const second = launchApp(first.sdk.disk, jest.fn().mockResolvedValue(ASA));
      void second.sdk.reset();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(second.named('$asa_attribution')).toHaveLength(0);
      expect(owed(second.sdk.disk)).toBe(false);
    });

    it('nobody was signed in: still sent, once', async () => {
      const { sdk, named } = launchApp(new Map(), lateAd());
      void sdk.reset();
      await jest.advanceTimersByTimeAsync(1000);
      await sdk.reset();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(named('$asa_attribution')).toHaveLength(1);
    });
  });
});
