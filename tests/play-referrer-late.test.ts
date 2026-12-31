// Google Play's install referrer: asked again after an error, stored for later launches, and
// sent as one set that is never mixed with another ad.

jest.mock('expo-application', () => ({
  nativeApplicationVersion: '1.0.0', nativeBuildVersion: '1',
  applicationId: 'com.datalyr.test', getInstallationTimeAsync: async () => new Date(0),
}), { virtual: true });
jest.mock('expo-device', () => ({
  modelName: 'Test Device', deviceName: 'Test Device', manufacturer: 'Test', osVersion: '14', isDevice: true,
}), { virtual: true });
jest.mock('expo-network', () => ({
  NetworkStateType: { WIFI: 'WIFI' },
  getNetworkStateAsync: async () => ({ type: 'WIFI', isConnected: true }),
}), { virtual: true });

type Build = 'bare' | 'Expo';
const answer = (referrerUrl: any) => ({ referrerUrl, referrerClickTimestamp: 1000, installBeginTimestamp: 2000 });
const PLAY_AD = answer('gclid=play-click&utm_source=google&utm_medium=cpc&utm_campaign=Spring%20sale');
const ORGANIC = answer('utm_source=google-play&utm_medium=organic');
const failure = (code: string) => Object.assign(new Error('no referrer'), { code });
/** A native module that answers in this order, then keeps to the last one. */
const playAnswers = (...steps: any[]) => {
  let i = 0;
  return jest.fn(async () => {
    const step = steps[Math.min(i++, steps.length - 1)];
    if (step instanceof Error) throw step;
    return step;
  });
};
const wait = (ms: number) => jest.advanceTimersByTimeAsync(ms);

/** One launch in a fresh registry, as a new process; `disk` is what the one before left. */
const launch = (native: jest.Mock | null, disk: Map<string, string> = new Map(), build: Build = 'bare', signals?: any) => {
  const sent: any[] = [];
  let sdk: any;
  let store: Map<string, string>;
  let integration: any;
  jest.isolateModules(() => {
    const RN = require('react-native');
    RN.Platform.OS = 'android';
    RN.NativeModules.DatalyrPlayInstallReferrer = native ? { getInstallReferrer: native, isAvailable: async () => true } : undefined;
    store = require('@react-native-async-storage/async-storage').__store;
    store.clear();
    disk.forEach((value, key) => store.set(key, value));
    if (signals) {
      jest.spyOn(require('../src/native/DatalyrNativeBridge').InstallSignalsBridge, 'getRestoreSignals').mockResolvedValue(signals);
    }
    const { DatalyrSDK } = build === 'bare' ? require('../src/datalyr-sdk') : { DatalyrSDK: require('../src/datalyr-sdk-expo').DatalyrSDKExpo };
    sdk = new DatalyrSDK();
    integration = require('../src/integrations').playInstallReferrerIntegration;
  });
  (globalThis as any).fetch = async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    if (body.event) sent.push(body);
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
  };
  const started = sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false });
  return {
    sdk, started, integration, disk: store!, sent,
    named: (name: string) => sent.filter((e) => e.event === name).map((e) => e.properties),
  };
};
const storedAd = (attribution: Record<string, any>, more: Record<string, any> = {}) =>
  new Map(Object.entries({ '@datalyr/attribution_data': attribution, '@datalyr/install_class': { install_type: 'new' }, ...more })
    .map(([key, value]) => [key, JSON.stringify(value)]));

// The first load compiles the SDK, which can take longer than one test may.
beforeAll(() => { require('../src/datalyr-sdk'); require('../src/datalyr-sdk-expo'); }, 60_000);
beforeEach(() => {
  jest.useFakeTimers();
  for (const level of ['warn', 'log', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe.each<Build>(['bare', 'Expo'])('a late answer (%s)', (build) => {
  it('an error, then an answer 2 s later: stored, one follow-up, nothing more on the next launch', async () => {
    const native = playAnswers(failure('PLAY_REFERRER_ERROR'), PLAY_AD);
    const first = launch(native, undefined, build);
    await wait(1000);
    expect(first.named('app_install')).toHaveLength(1);
    expect(first.named('app_install')[0].gclid).toBeUndefined();
    await wait(60_000);
    expect(native).toHaveBeenCalledTimes(2);
    expect(first.named('$install_referrer')).toHaveLength(1);
    expect(first.named('$install_referrer')[0]).toMatchObject({
      gclid: 'play-click', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'Spring sale',
      install_referrer_url: PLAY_AD.referrerUrl, attribution_source: 'play_install_referrer',
      referrer_click_timestamp: 1000, install_begin_timestamp: 2000,
    });

    const again = playAnswers(answer('gclid=another'));
    const second = launch(again, first.disk, build);
    await wait(1000);
    await second.sdk.track('purchase');
    await wait(60_000);
    expect(again).not.toHaveBeenCalled();
    expect(second.named('$install_referrer')).toHaveLength(0);
    expect(second.named('app_install')).toHaveLength(0);
    expect(second.named('purchase')[0].gclid).toBe('play-click');
  });
});

describe('asking Google Play', () => {
  it.each([
    ['an error', failure('PLAY_REFERRER_ERROR')],
    ['a plain null (older native code)', null],
    ['an answer without a referrer', answer(undefined)],
  ])('%s: three tries, about 2 and 6 seconds later', async (_, step) => {
    const native = playAnswers(step);
    const { named } = launch(native);
    for (const [ms, calls] of [[1900, 1], [200, 2], [3700, 2], [300, 3], [600_000, 3]]) {
      await wait(ms);
      expect(native).toHaveBeenCalledTimes(calls);
    }
    expect(named('$install_referrer')).toHaveLength(0);
  });

  it.each(['PLAY_REFERRER_NOT_AVAILABLE', 'PLAY_REFERRER_NO_ANSWER'])('%s: not asked again in this launch', async (code) => {
    const native = playAnswers(failure(code));
    const { disk, named } = launch(native);
    await wait(60_000);
    expect(native).toHaveBeenCalledTimes(1);
    expect(disk.has('@datalyr/play_referrer')).toBe(false);
    expect(named('app_install')).toHaveLength(1);
  });

  it('no native module (Expo Go): no error, no tries, nothing owed', async () => {
    const { started, disk, named } = launch(null, undefined, 'Expo');
    await wait(60_000);
    await expect(started).resolves.toBeUndefined();
    expect(named('app_install')).toHaveLength(1);
    expect([...disk.keys()].filter((key) => key.includes('play_referrer'))).toEqual([]);
  });

  it('start-up does not wait for the later tries', async () => {
    const { sdk } = launch(playAnswers(failure('PLAY_REFERRER_ERROR')));
    await wait(500);
    expect(sdk.getStatus().initialized).toBe(true);
  });

  it('answered at once: app_install carries it, no follow-up', async () => {
    const { named, disk } = launch(playAnswers(PLAY_AD));
    await wait(60_000);
    expect(named('app_install')[0]).toMatchObject({ gclid: 'play-click', utm_campaign: 'Spring sale' });
    expect(named('$install_referrer')).toHaveLength(0);
    expect(JSON.parse(disk.get('@datalyr/play_referrer')!).referrerUrl).toBe(PLAY_AD.referrerUrl);
  });

  it('closed before the answer: the next launch asks, and sends it once', async () => {
    const first = launch(playAnswers(failure('PLAY_REFERRER_ERROR')));
    await wait(1000);
    const second = launch(playAnswers(PLAY_AD), first.disk);
    await wait(60_000);
    expect(second.named('$install_referrer')).toHaveLength(1);
    const third = launch(playAnswers(PLAY_AD), second.disk);
    await wait(60_000);
    expect(third.named('$install_referrer')).toHaveLength(0);
  });

  it('an install tracked by an older version gets no follow-up', async () => {
    const disk = storedAd({}, { '@datalyr/first_launch_time': '2026-01-01T00:00:00.000Z' });
    const { named } = launch(playAnswers(failure('PLAY_REFERRER_ERROR'), PLAY_AD), disk);
    await wait(60_000);
    expect(named('app_install')).toHaveLength(0);
    expect(named('$install_referrer')).toHaveLength(0);
  });

  it('an existing user gets no follow-up', async () => {
    const disk = storedAd({}, { '@datalyr/install_class': { install_type: 'existing_user', detection_method: 'hint' } });
    const { named } = launch(playAnswers(failure('PLAY_REFERRER_ERROR'), PLAY_AD), disk);
    await wait(60_000);
    expect(named('$sdk_first_launch_existing')).toHaveLength(1);
    expect(named('$install_referrer')).toHaveLength(0);
  });

  it('nothing is sent after destroy()', async () => {
    const { sdk, named } = launch(playAnswers(failure('PLAY_REFERRER_ERROR'), PLAY_AD));
    await wait(1000);
    sdk.destroy();
    await wait(60_000);
    expect(named('$install_referrer')).toHaveLength(0);
  });

  it('a restored backup on a new install: the old answer is dropped', async () => {
    const disk = storedAd({}, {
      '@datalyr/first_launch_time': '2026-01-01T00:00:00.000Z',
      '@datalyr/play_referrer': { ...answer('gclid=old-install'), gclid: 'old-install' },
      '@datalyr/play_referrer_retired': true,
    });
    const now = Date.now();
    const native = playAnswers(PLAY_AD);
    const { sdk, named } = launch(native, disk, 'bare', { backupMarkerPresent: false, containerCreatedAtMs: now - 60_000, lastUpdateTimeMs: now - 60_000 });
    await wait(1000);
    expect(named('app_install')[0]).toMatchObject({ install_type: 'reinstall', gclid: 'play-click' });
    await sdk.track('purchase');
    await wait(1000);
    expect(named('purchase')[0].gclid).toBe('play-click');
  });
});

describe('reset() before Google Play answered', () => {
  const late = () => playAnswers(failure('PLAY_REFERRER_ERROR'), PLAY_AD);
  const owed = (disk: Map<string, string>) => disk.has('@datalyr/play_referrer_follow_up_owed');

  it('a signed-in user left: not sent for the next one', async () => {
    const { sdk, disk, named } = launch(late());
    await wait(1000);
    await sdk.identify('user_a');
    expect(owed(disk)).toBe(true);
    void sdk.reset();
    void sdk.identify('user_b');
    await wait(60_000);
    expect(named('$install_referrer')).toHaveLength(0);
    expect(owed(disk)).toBe(false);
  });

  it('a signed-in user left: not sent on the next launch either', async () => {
    const first = launch(playAnswers(failure('PLAY_REFERRER_ERROR')));
    await wait(1000);
    await first.sdk.identify('user_a');
    await first.sdk.reset();
    await first.sdk.identify('user_b');
    const second = launch(playAnswers(PLAY_AD), first.disk);
    await wait(60_000);
    expect(second.named('$install_referrer')).toHaveLength(0);
  });

  it('nobody was signed in: still sent, once', async () => {
    const { sdk, named } = launch(late());
    await wait(1000);
    await sdk.reset();
    await wait(60_000);
    expect(named('$install_referrer')).toHaveLength(1);
  });
});

describe('how long the answer is used', () => {
  const DAY = 24 * 3600 * 1000;
  const purchase = async ({ sdk, named }: ReturnType<typeof launch>) => {
    await sdk.track('purchase');
    await wait(1000);
    return named('purchase').pop();
  };

  it('on other events until 90 days after the install', async () => {
    const first = launch(playAnswers(PLAY_AD));
    await wait(1000);
    jest.setSystemTime(Date.now() + 89 * DAY);
    const early = launch(playAnswers(null), first.disk);
    await wait(1000);
    expect((await purchase(early)).gclid).toBe('play-click');
    jest.setSystemTime(Date.now() + DAY);
    // The app was open all the time.
    expect((await purchase(early)).gclid).toBeUndefined();
    const late = launch(playAnswers(null), early.disk);
    await wait(1000);
    const properties = await purchase(late);
    expect(properties.gclid).toBeUndefined();
    expect(properties.utm_source).toBeUndefined();
    expect(late.sdk.getPlayInstallReferrer()).toBeNull();
  });

  it('install time unknown: until 90 days after it was stored', async () => {
    const first = launch(playAnswers(PLAY_AD));
    await wait(1000);
    first.disk.set('@datalyr/first_launch_time', '"unknown"');
    const early = launch(playAnswers(null), first.disk);
    await wait(1000);
    expect((await purchase(early)).gclid).toBe('play-click');
    jest.setSystemTime(Date.now() + 90 * DAY);
    const late = launch(playAnswers(null), early.disk);
    await wait(1000);
    expect((await purchase(late)).gclid).toBeUndefined();
  });

  it('a late $install_referrer carries it after 90 days too', async () => {
    const first = launch(playAnswers(failure('PLAY_REFERRER_ERROR')));
    await wait(1000);
    jest.setSystemTime(Date.now() + 91 * DAY);
    const second = launch(playAnswers(PLAY_AD), first.disk);
    await wait(1000);
    expect(second.named('$install_referrer')[0].gclid).toBe('play-click');
  });

  it('not once a signed-in user has logged out, and Google Play is not asked again', async () => {
    const first = launch(playAnswers(PLAY_AD));
    await wait(1000);
    await first.sdk.identify('user_a');
    expect((await purchase(first)).gclid).toBe('play-click');
    void first.sdk.track('last_of_a');
    void first.sdk.reset();
    void first.sdk.identify('user_b');
    expect((await purchase(first)).gclid).toBeUndefined();
    expect(first.named('last_of_a')[0].gclid).toBe('play-click');
    expect(first.sdk.getPlayInstallReferrer()).toBeNull();
    expect([...first.disk.values()].join()).not.toContain('play-click');

    const native = playAnswers(PLAY_AD);
    const second = launch(native, first.disk);
    await wait(60_000);
    expect((await purchase(second)).gclid).toBeUndefined();
    expect(native).not.toHaveBeenCalled();
  });

  it('a stored user who leaves before start-up has loaded them: the same', async () => {
    const first = launch(playAnswers(PLAY_AD));
    await wait(1000);
    await first.sdk.identify('user_a');
    await wait(1000);
    const second = launch(playAnswers(PLAY_AD), first.disk);
    void second.sdk.reset();
    await wait(1000);
    expect((await purchase(second)).gclid).toBeUndefined();
    expect(second.disk.has('@datalyr/play_referrer')).toBe(false);
  });

  it('an answer that arrives after the logout is not used or stored', async () => {
    const { sdk, disk, named } = launch(jest.fn(() => new Promise((resolve) => { setTimeout(() => resolve(PLAY_AD), 20_000); })) as any);
    await wait(15_000);
    await sdk.identify('user_a');
    await sdk.reset();
    await wait(60_000);
    await sdk.track('purchase');
    await wait(1000);
    expect(named('purchase')[0].gclid).toBeUndefined();
    expect(disk.has('@datalyr/play_referrer')).toBe(false);
  });

  it('nobody was signed in: reset() keeps it', async () => {
    const first = launch(playAnswers(PLAY_AD));
    await wait(1000);
    await first.sdk.reset();
    expect((await purchase(first)).gclid).toBe('play-click');
    const second = launch(playAnswers(null), first.disk);
    await wait(1000);
    expect((await purchase(second)).gclid).toBe('play-click');
  });
});

describe('the event id of $install_referrer', () => {
  const owedAgain = (disk: Map<string, string>) => new Map([...disk, ['@datalyr/play_referrer_follow_up_owed', 'true']]);
  const lateId = ({ sent }: ReturnType<typeof launch>) => sent.filter((e) => e.event === '$install_referrer').map((e) => e.eventId);
  const late = () => playAnswers(failure('PLAY_REFERRER_ERROR'), PLAY_AD);

  it('is the same when a later launch of the same install repeats it', async () => {
    const first = launch(late());
    await wait(60_000);
    const second = launch(late(), owedAgain(first.disk));
    await wait(60_000);
    expect(lateId(first)).toHaveLength(1);
    expect(lateId(second)).toEqual(lateId(first));
  });

  it('is another one for a new install that got the backup of the old one', async () => {
    const first = launch(late());
    await wait(3 * 3600_000);
    const now = Date.now();
    const second = launch(late(), first.disk, 'bare', { backupMarkerPresent: false, containerCreatedAtMs: now - 60_000, lastUpdateTimeMs: now - 60_000 });
    await wait(60_000);
    expect(second.named('app_install')[0].install_type).toBe('reinstall');
    expect(second.sdk.getAnonymousId()).toBe(first.sdk.getAnonymousId());
    expect(lateId(second)).toHaveLength(1);
    expect(lateId(second)).not.toEqual(lateId(first));
  });
});

describe('one set, never mixed', () => {
  const OLDER_AD = {
    utm_source: 'newsletter', utm_id: 'n1', campaign_source: 'newsletter', fbclid: 'older-click', campaign_id: 'c-old',
    deep_link_url: 'app://open?fbclid=older-click', lyr: 'older',
  };
  const older = Object.keys(OLDER_AD).filter((key) => key !== 'utm_source');

  it('app_install carries the Play ad only, other events the stored one only', async () => {
    const { sdk, named } = launch(playAnswers(PLAY_AD), storedAd(OLDER_AD));
    await wait(1000);
    const [install] = named('app_install');
    expect(install).toMatchObject({ gclid: 'play-click', utm_source: 'google', utm_campaign: 'Spring sale', event_type: 'install' });
    for (const key of older) expect([key, install[key]]).toEqual([key, undefined]);
    await sdk.track('purchase');
    await wait(1000);
    expect(named('purchase')[0]).toMatchObject(OLDER_AD);
    expect(named('purchase')[0].gclid).toBeUndefined();
    expect(named('purchase')[0].utm_campaign).toBeUndefined();
    expect(sdk.getAttributionData()).toMatchObject(OLDER_AD);
  });

  it.each([['lyr', 'summer'], ['campaign_id', 'c-1'], ['ad_id', 'a-1']])('only %s stored: later events keep it, app_install carries the Play ad', async (key, value) => {
    const { sdk, named } = launch(playAnswers(PLAY_AD), storedAd({ [key]: value }));
    await wait(1000);
    await sdk.track('purchase');
    await wait(1000);
    expect(named('app_install')[0].gclid).toBe('play-click');
    expect(named('app_install')[0][key]).toBeUndefined();
    expect(named('purchase')[0][key]).toBe(value);
    expect(named('purchase')[0].gclid).toBeUndefined();
  });

  it('$install_referrer carries the Play ad only', async () => {
    const { named } = launch(playAnswers(failure('PLAY_REFERRER_ERROR'), PLAY_AD), storedAd(OLDER_AD));
    await wait(60_000);
    expect(named('app_install')[0]).toMatchObject(OLDER_AD);
    const [late] = named('$install_referrer');
    expect(late).toMatchObject({ gclid: 'play-click', utm_source: 'google' });
    for (const key of older) expect([key, late[key]]).toEqual([key, undefined]);
  });

  it('a click id of a DATALYR link counts as an ad', async () => {
    const { named } = launch(playAnswers(answer('dl_click_id=play-fb&dl_click_id_type=fbclid')), storedAd(OLDER_AD));
    await wait(1000);
    expect(named('app_install')[0]).toMatchObject({ clickId: 'play-fb', clickIdType: 'fbclid' });
    expect(named('app_install')[0].fbclid).toBeUndefined();
  });

  it.each([['organic', ORGANIC], ['(not set)', answer('utm_source=(not%20set)&utm_medium=(not%20set)')]])('%s never replaces a stored ad', async (_, organic) => {
    const { sdk, named } = launch(playAnswers(organic), storedAd({ gbraid: 'stored-click' }));
    await wait(1000);
    await sdk.track('purchase');
    await wait(1000);
    for (const name of ['app_install', 'purchase']) {
      expect(named(name)[0].gbraid).toBe('stored-click');
      expect(named(name)[0].utm_medium).toBeUndefined();
      expect(named(name)[0].utm_source).toBeUndefined();
    }
  });

  it('organic fills in when nothing is stored', async () => {
    const { named } = launch(playAnswers(ORGANIC));
    await wait(1000);
    expect(named('app_install')[0]).toMatchObject({ utm_source: 'google-play', utm_medium: 'organic' });
  });

  it('what the app passes to an event wins', async () => {
    const { sdk, named } = launch(playAnswers(PLAY_AD));
    await wait(1000);
    await sdk.track('purchase', { utm_source: 'push' });
    await wait(1000);
    expect(named('purchase')[0]).toMatchObject({ utm_source: 'push', gclid: 'play-click' });
  });
});
