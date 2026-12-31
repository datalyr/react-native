// An install lookup that got no usable answer is asked again while the user is still in the
// app: when the network returns, or when the app comes forward. A match is marked as answered
// only once its event is stored, and a reset() decides whose the outcome is.

let mockPhone = { isConnected: true, isInternetReachable: true as boolean | null, type: 'wifi' };
let mockNetworkListener: (state: any) => void = () => {};
jest.mock('@react-native-community/netinfo', () => ({
  default: {
    fetch: async () => mockPhone,
    addEventListener: (listener: any) => { mockNetworkListener = listener; return () => {}; },
  },
}));
jest.mock('expo-application', () => ({
  nativeApplicationVersion: '1.0.0', nativeBuildVersion: '1',
  applicationId: 'com.datalyr.test', getInstallationTimeAsync: async () => new Date(0),
}), { virtual: true });
jest.mock('expo-device', () => ({
  modelName: 'Test Device', deviceName: 'Test Device', manufacturer: 'Test', osVersion: '17.0', isDevice: true,
}), { virtual: true });
jest.mock('expo-network', () => ({
  NetworkStateType: { WIFI: 'WIFI' },
  getNetworkStateAsync: async () => ({ type: 'WIFI', isConnected: true }),
}), { virtual: true });

import AsyncStorage from '@react-native-async-storage/async-storage';
import { DatalyrSDK } from '../src/datalyr-sdk';
import { DatalyrSDKExpo } from '../src/datalyr-sdk-expo';
import { attributionManager } from '../src/attribution';
import { AdvertiserInfoBridge } from '../src/native/DatalyrNativeBridge';
import { networkStatusManager } from '../src/network-status';
import { STORAGE_KEYS } from '../src/utils';

const RN = require('react-native');
const START = Date.parse('2026-12-01T12:00:00Z');
const MINUTE = 60_000;
const real = { ...(AsyncStorage as any) };
const disk: Map<string, string> = real.__store;

let sent: any[] = [];
let lookups: any[] = [];
let respond: () => Promise<any>;
let att: number;
let appState: (state: string) => void;

const wait = (ms: number) => jest.advanceTimersByTimeAsync(ms);
const events = (name: string) => sent.filter((e) => e.event === name);
const matches = () => events('$web_attribution_matched');
const outcomes = () => events('$attribution_match').map((e) => e.properties.reason);
const stored = (key: keyof typeof STORAGE_KEYS) => JSON.parse(disk.get(STORAGE_KEYS[key]) ?? 'null');
const answer = (json: any, status = 200) => ({ ok: status < 300, status, headers: { get: () => null }, json: async () => json });
const MATCH = { found: true, attribution: { visitor_id: 'web', fbclid: 'click', utm_source: 'facebook' } };
const fails = async () => { throw new TypeError('Network request failed'); };
const network = (isConnected: boolean) => {
  mockPhone = { isConnected, isInternetReachable: isConnected, type: isConnected ? 'wifi' : 'none' };
  mockNetworkListener(mockPhone);
};
const foreground = () => { appState('background'); appState('active'); };
/** A lookup that stays in the air until the test answers it. */
const held = () => {
  let settle!: (value: any) => void;
  let fail!: (error: Error) => void;
  const pending = new Promise<any>((resolve, reject) => { settle = resolve; fail = reject; });
  respond = () => pending;
  return { settle: (json: any) => settle(answer(json)), fail: () => fail(new TypeError('Network request failed')) };
};
const kill = () => {
  jest.clearAllTimers();
  networkStatusManager.destroy();
  Object.assign(attributionManager as any, { initialized: false, isFirstLaunch: false, installTimeMs: null });
  (attributionManager as any).lookupState?.clear();
};

let createSDK: () => any = () => new DatalyrSDK();
const launch = async (config: Record<string, any> = {}) => {
  const sdk = createSDK();
  void sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false, ...config });
  await wait(1000);
  return sdk;
};

beforeEach(async () => {
  jest.useFakeTimers({ now: START });
  for (const level of ['warn', 'log', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => {});
  jest.spyOn(RN.AppState, 'addEventListener').mockImplementation(((_: string, listener: any) => {
    appState = listener;
    return { remove() {} };
  }) as any);
  jest.spyOn(AdvertiserInfoBridge, 'getAdvertiserInfo').mockImplementation(async () =>
    ({ att_status: att, advertiser_tracking_enabled: att === 3 }));
  await real.clear();
  await attributionManager.clearAttributionData();
  kill();
  mockPhone = { isConnected: true, isInternetReachable: true, type: 'wifi' };
  att = 0;
  sent = [];
  lookups = [];
  respond = async () => answer(MATCH);
  createSDK = () => new DatalyrSDK();
  (globalThis as any).fetch = async (url: string, init: any) => {
    const body = JSON.parse(init.body);
    if (url.endsWith('/attribution/deferred-lookup')) {
      lookups.push(body);
      return respond();
    }
    if (body.event) sent.push(body);
    return answer({});
  };
});
afterEach(() => {
  kill();
  Object.assign(AsyncStorage, real);
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe.each([['bare', () => new DatalyrSDK()], ['Expo', () => new DatalyrSDKExpo()]])('asking again (%s)', (_, create) => {
  beforeEach(() => { createSDK = create; });

  it('offline at first open, online after 5 minutes: asked, matched, sent', async () => {
    mockPhone = { isConnected: false, isInternetReachable: false, type: 'none' };
    const sdk = await launch();
    expect(lookups).toHaveLength(0);
    expect(stored('DEFERRED_LOOKUP_ATTEMPTS')).toBeNull();
    await wait(5 * MINUTE);
    network(true);
    await wait(1000);
    expect(lookups).toHaveLength(1);
    expect(stored('DEFERRED_LOOKUP_ATTEMPTS')).toBe(1);
    expect(matches()).toHaveLength(1);
    expect(matches()[0].properties.fbclid).toBe('click');
    expect(sdk.getAttributionData().fbclid).toBe('click');
    expect(stored('DEFERRED_LOOKUP_RESOLVED')).toBe(true);
    // Offline is told apart from "no match", once.
    expect(outcomes()).toEqual(['request_failed', 'matched']);
  });
});

describe('asking again', () => {
  it('three times offline spends no attempt and reports one failure', async () => {
    mockPhone = { isConnected: false, isInternetReachable: false, type: 'none' };
    await launch();
    for (let i = 0; i < 3; i++) { foreground(); await wait(MINUTE); }
    expect(lookups).toHaveLength(0);
    expect(stored('DEFERRED_LOOKUP_ATTEMPTS')).toBeNull();
    respond = async () => answer({ found: false, reason: 'no_web_traffic' });
    network(true);
    await wait(1000);
    expect(outcomes()).toEqual(['request_failed', 'no_web_traffic']);
  });

  it('a failure, then two foregrounds within 30 s: one more request', async () => {
    respond = fails;
    await launch();
    foreground();
    await wait(1000);
    expect(lookups).toHaveLength(1); // too soon after the first
    await wait(30_000);
    foreground();
    await wait(10_000);
    foreground();
    await wait(10_000);
    expect(lookups).toHaveLength(2);
    expect(new Set(lookups.map((body) => body.anonymous_id)).size).toBe(1);
  });

  it('a network that returns within 30 s of the failed request: asked when the 30 s are over', async () => {
    respond = fails;
    await launch();
    respond = async () => answer(MATCH);
    network(false);
    await wait(2000);
    network(true);
    await wait(10_000);
    expect(lookups).toHaveLength(1);
    await wait(20_000);
    expect(lookups).toHaveLength(2);
    expect(matches()).toHaveLength(1);
  });

  it('not after an hour', async () => {
    respond = fails;
    await launch();
    await wait(60 * MINUTE);
    foreground();
    network(false);
    network(true);
    await wait(MINUTE);
    expect(lookups).toHaveLength(1);
  });

  it('one attempt stays free for a later launch, however often the app comes forward', async () => {
    respond = async () => answer({}, 503);
    await launch();
    for (let i = 0; i < 8; i++) { await wait(MINUTE); foreground(); }
    network(false);
    network(true);
    await wait(MINUTE);
    expect(lookups).toHaveLength(2);
    expect(stored('DEFERRED_LOOKUP_ATTEMPTS')).toBe(2);

    kill();
    respond = async () => answer(MATCH);
    await launch();
    expect(lookups).toHaveLength(3);
    expect(matches()).toHaveLength(1);
  });

  it('a launch that uses the last attempt does not ask again', async () => {
    respond = fails;
    for (let i = 0; i < 3; i++) {
      await launch();
      await wait(MINUTE);
      foreground();
      await wait(1000);
      kill();
    }
    expect(lookups).toHaveLength(3);
  });

  it('storage full: the limits still hold', async () => {
    respond = fails;
    (AsyncStorage as any).setItem = async () => { throw new Error('full'); };
    await launch();
    for (let i = 0; i < 50; i++) { await wait(MINUTE); foreground(); }
    await wait(1000);
    expect(lookups).toHaveLength(2);
  });

  it('not once six requests went out', async () => {
    respond = fails;
    await launch();
    disk.set(STORAGE_KEYS.DEFERRED_LOOKUP_REQUESTS, '6');
    await wait(MINUTE);
    foreground();
    await wait(1000);
    expect(lookups).toHaveLength(1);
  });

  it('never two at once', async () => {
    respond = fails;
    await launch();
    await wait(MINUTE);
    const air = held();
    foreground();
    await wait(100);
    network(false);
    network(true);
    foreground();
    await wait(1000);
    expect(lookups).toHaveLength(2);
    air.settle(MATCH);
    await wait(MINUTE);
    expect(lookups).toHaveLength(2);
    expect(matches()).toHaveLength(1);
  });

  it.each(['no_candidates', 'att_not_authorized'])('not after the answer %s', async (reason) => {
    respond = async () => answer({ found: false, reason });
    await launch();
    await wait(MINUTE);
    network(false);
    network(true);
    foreground();
    await wait(MINUTE);
    expect(lookups).toHaveLength(1);
    expect(stored('DEFERRED_LOOKUP_RESOLVED')).toBeNull();
  });

  it('ATT refused after a failed request: asked once more, then only after a grant', async () => {
    att = 2;
    respond = fails;
    await launch();
    respond = async () => answer(att === 3 ? MATCH : { found: false, reason: 'att_not_authorized' });
    for (let i = 0; i < 3; i++) { await wait(MINUTE); network(false); network(true); }
    await wait(MINUTE);
    expect(lookups.map((body) => body.att_status)).toEqual([2, 2]);
    att = 3;
    foreground();
    await wait(1000);
    expect(lookups).toHaveLength(3);
    expect(matches()).toHaveLength(1);
  });

  it.each([[undefined, 2], [true, 2], [false, 1]])('a timeout with deferredLookupTimeoutRetry %s: %i requests', async (option, count) => {
    respond = () => new Promise((_, reject) => { setTimeout(() => reject(new Error('Aborted')), 10_001); });
    await launch(option === undefined ? {} : { deferredLookupTimeoutRetry: option });
    await wait(25_000);
    expect(lookups).toHaveLength(count);
    expect(stored('DEFERRED_LOOKUP_ATTEMPTS')).toBe(1);
  });

  it('nothing is asked after destroy()', async () => {
    respond = fails;
    const sdk = await launch();
    network(false);
    network(true);
    await wait(100);
    sdk.destroy();
    await wait(MINUTE);
    expect(lookups).toHaveLength(1);
  });

  it('initialize() does not wait for it', async () => {
    respond = fails;
    const sdk = createSDK();
    let done = false;
    void sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false }).then(() => { done = true; });
    await wait(500);
    expect(done).toBe(true);
    expect(events('app_install')).toHaveLength(1);
  });
});

describe('keeping the answer', () => {
  const eventIds = (name: string) => events(name).filter((e) => e.properties.matched !== false).map((e) => e.eventId);

  it('sent but not stored, then matched again on the next launch: the same event ids', async () => {
    const setItem = real.setItem;
    (AsyncStorage as any).setItem = (key: string, value: string) =>
      (value.includes('$web_attribution_matched') || value.includes('"reason":"matched"')
        ? Promise.reject(new Error('full')) : setItem(key, value));
    await launch();
    expect(matches()).toHaveLength(1);
    Object.assign(AsyncStorage, real);
    kill();
    await launch();
    for (const name of ['$web_attribution_matched', '$attribution_match']) {
      const ids = eventIds(name);
      expect(ids).toHaveLength(2);
      expect(ids[0]).toBe(ids[1]);
      expect(ids[0]).toContain(lookups[0].anonymous_id);
    }
    expect(eventIds('$web_attribution_matched')[0]).not.toBe(eventIds('$attribution_match')[0]);
  });

  it('closed between storing the event and marking the answer: the same event id', async () => {
    const setItem = real.setItem;
    (AsyncStorage as any).setItem = (key: string, value: string) =>
      (key === STORAGE_KEYS.DEFERRED_LOOKUP_RESOLVED ? new Promise(() => {}) : setItem(key, value));
    await launch();
    Object.assign(AsyncStorage, real);
    kill();
    await launch();
    expect(lookups).toHaveLength(2);
    expect(new Set(eventIds('$web_attribution_matched')).size).toBe(1);
  });

  it('the match event cannot be stored: the lookup stays open', async () => {
    const setItem = real.setItem;
    (AsyncStorage as any).setItem = (key: string, value: string) =>
      (key.startsWith(STORAGE_KEYS.EVENT_QUEUE) && value.includes('$web_attribution_matched')
        ? Promise.reject(new Error('full')) : setItem(key, value));
    await launch();
    expect(stored('DEFERRED_LOOKUP_RESOLVED')).toBeNull();
    Object.assign(AsyncStorage, real);
    kill();
    await launch();
    expect(lookups).toHaveLength(2);
    expect(stored('DEFERRED_LOOKUP_RESOLVED')).toBe(true);
  });

  it('is marked as answered only after the match event is on disk', async () => {
    const order: string[] = [];
    const setItem = real.setItem;
    (AsyncStorage as any).setItem = async (key: string, value: string) => {
      if (key === STORAGE_KEYS.EVENT_QUEUE && value.includes('$web_attribution_matched')) order.push('event');
      if (key === STORAGE_KEYS.DEFERRED_LOOKUP_RESOLVED) order.push('answered');
      return setItem(key, value);
    };
    await launch();
    expect(order.slice(0, 2)).toEqual(['event', 'answered']);
  });
});

describe('reset()', () => {
  const idsOf = (sdk: any) => { const { anonymousId, visitorId, sessionId } = sdk.getStatus(); return [anonymousId, visitorId, sessionId]; };
  /** Nothing on disk names the ids from before, except events that wait to be sent. */
  const expectForgotten = (ids: string[]) => {
    for (const [key, value] of disk) {
      if (key.startsWith(STORAGE_KEYS.EVENT_QUEUE)) continue;
      for (const id of ids) expect([key, value]).toEqual([key, expect.not.stringContaining(id)]);
    }
  };
  /** Everything that could ask again, and a relaunch. */
  const tryEverything = async () => {
    await wait(MINUTE);
    network(false);
    network(true);
    await wait(MINUTE);
    foreground();
    await wait(MINUTE);
    kill();
    await launch();
  };

  it.each([['a fresh no_candidates', { found: false, reason: 'no_candidates' }], ['a match', MATCH]])('answered with %s: never asked again', async (_, json) => {
    respond = async () => answer(json);
    const sdk = await launch();
    const ids = idsOf(sdk);
    await sdk.reset();
    await tryEverything();
    expect(lookups).toHaveLength(1);
    expectForgotten(ids);
  });

  it('att_not_authorized: stays open, asked with the new id after the grant', async () => {
    respond = async () => answer(att === 3 ? MATCH : { found: false, reason: 'att_not_authorized' });
    const sdk = await launch();
    const ids = idsOf(sdk);
    await sdk.reset();
    await wait(MINUTE);
    expect(lookups).toHaveLength(1);
    att = 3;
    foreground();
    await wait(1000);
    expect(lookups).toHaveLength(2);
    expect(lookups[1].anonymous_id).toBe(sdk.getAnonymousId());
    expect(lookups[1].anonymous_id).not.toBe(ids[0]);
    expectForgotten(ids);
  });

  it.each([
    ['a network error', fails],
    ['a 503', async () => answer({}, 503)],
    ['an unreadable answer', async () => ({ ...answer({}), json: async () => { throw new SyntaxError('<'); } })],
  ])('after %s: may have reached the server, not asked again', async (_, how) => {
    respond = how;
    const sdk = await launch();
    const ids = idsOf(sdk);
    await sdk.reset();
    await tryEverything();
    expect(lookups).toHaveLength(1);
    expectForgotten(ids);
  });

  it('storage full: after a failed request, not asked for the next user', async () => {
    const setItem = real.setItem;
    (AsyncStorage as any).setItem = (key: string, value: string) =>
      (key.startsWith('@datalyr/deferred_lookup') ? Promise.reject(new Error('full')) : setItem(key, value));
    respond = fails;
    const sdk = await launch();
    await sdk.identify('user_a');
    await sdk.reset();
    await sdk.identify('user_b');
    respond = async () => answer(MATCH);
    await wait(MINUTE);
    foreground();
    await wait(MINUTE);
    expect(lookups).toHaveLength(1);
    expect(matches()).toHaveLength(0);
  });

  it('a request of the launch before may have reached the server: not asked again', async () => {
    held();
    await launch();
    kill(); // closed while the request was in the air
    respond = async () => answer(MATCH);
    const sdk = createSDK();
    void sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false });
    await sdk.reset();
    await wait(1000);
    expect(lookups).toHaveLength(1);
    expect(matches()).toHaveLength(0);
  });

  it('a request of the launch before, reset() at any moment of the next launch: never asked with the new id', async () => {
    for (let at = 0; at <= 120; at += 3) {
      await real.clear();
      Object.assign(AsyncStorage, real);
      jest.setSystemTime(START);
      respond = fails;
      const first = await launch({ deferredLookupTimeoutRetry: false });
      const old = first.getAnonymousId();
      kill();
      lookups = [];
      for (const name of ['getItem', 'setItem', 'removeItem']) {
        (AsyncStorage as any)[name] = (...args: any[]) => new Promise((resolve) => { setTimeout(() => resolve(real[name](...args)), 3); });
      }
      const sdk = createSDK();
      void sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false });
      await wait(at);
      void sdk.reset();
      await wait(2000);
      expect([at, lookups.filter((body) => body.anonymous_id !== old)]).toEqual([at, []]);
      kill();
    }
  });

  it('in the air, a user signed in: the match is sent once as theirs, and nothing is merged', async () => {
    respond = fails;
    const sdk = await launch();
    await sdk.identify('user_a');
    await sdk.setAttributionData({ utm_campaign: 'of_a' });
    const ids = idsOf(sdk);
    await wait(MINUTE);
    const air = held();
    foreground();
    await wait(1000);
    expect(lookups).toHaveLength(2);
    void sdk.reset();
    void sdk.identify('user_b');
    await sdk.setAttributionData({ utm_campaign: 'of_b', gclid: 'click-of-b' });
    await wait(500);
    air.settle(MATCH);
    await tryEverything();
    expect(matches()).toHaveLength(1);
    const [match] = matches();
    expect([match.anonymousId, match.userId, match.context.session_id]).toEqual([ids[0], 'user_a', ids[2]]);
    expect(match.properties.fbclid).toBe('click');
    expect(match.properties.gclid).toBeUndefined();
    expect(events('$attribution_match').filter((e) => e.properties.matched).map((e) => e.userId)).toEqual(['user_a']);
    expect(sdk.getAttributionData().fbclid).toBeUndefined();
    expect(disk.get(STORAGE_KEYS.ATTRIBUTION_DATA)).not.toContain('"click"');
    expect(lookups).toHaveLength(2);
    expectForgotten(ids);
  });

  it('in the air, nobody signed in: merged and sent once under the new ids', async () => {
    const air = held();
    const sdk = await launch();
    const ids = idsOf(sdk);
    void sdk.reset();
    await wait(500);
    air.settle(MATCH);
    await wait(1000);
    expect(matches().map((e) => e.anonymousId)).toEqual([sdk.getAnonymousId()]);
    expect(sdk.getAnonymousId()).not.toBe(ids[0]);
    expect(sdk.getAttributionData().fbclid).toBe('click');
    await tryEverything();
    expect(lookups).toHaveLength(1);
    expectForgotten(ids);
  });

  it('in the air, then no answer: not asked again', async () => {
    const air = held();
    const sdk = await launch();
    void sdk.reset();
    await wait(500);
    air.fail();
    await tryEverything();
    expect(lookups).toHaveLength(1);
  });

  it('in the air, then att_not_authorized: stays open for the new id', async () => {
    const air = held();
    const sdk = await launch();
    void sdk.reset();
    await wait(500);
    air.settle({ found: false, reason: 'att_not_authorized' });
    await wait(500);
    expect(stored('DEFERRED_LOOKUP_RESOLVED')).toBeNull();
    respond = async () => answer(MATCH);
    att = 3;
    foreground();
    await wait(1000);
    expect(lookups.map((body) => body.anonymous_id)[1]).toBe(sdk.getAnonymousId());
    expect(matches()).toHaveLength(1);
  });

  it.each(['after', 'during'])('a request that may have arrived, then att_not_authorized, reset() %s it: not asked for the next user', async (when) => {
    respond = fails;
    const sdk = await launch();
    await sdk.identify('user_a');
    await wait(MINUTE);
    const air = held();
    foreground();
    await wait(1000);
    expect(lookups).toHaveLength(2);
    if (when === 'during') await sdk.reset();
    air.settle({ found: false, reason: 'att_not_authorized' });
    await wait(1000);
    if (when === 'after') await sdk.reset();
    await sdk.identify('user_b');
    respond = async () => answer(MATCH);
    att = 3;
    await tryEverything();
    expect(lookups).toHaveLength(2);
    expect(matches()).toHaveLength(0);
  });

  it('only never sent: stays open, asked with the new id', async () => {
    mockPhone = { isConnected: false, isInternetReachable: false, type: 'none' };
    const sdk = await launch();
    const ids = idsOf(sdk);
    await sdk.reset();
    network(true);
    await wait(1000);
    expect(lookups.map((body) => body.anonymous_id)).toEqual([sdk.getAnonymousId()]);
    expect(matches().map((e) => e.anonymousId)).toEqual([sdk.getAnonymousId()]);
    expectForgotten(ids);
  });

  it('an attempt stored by an older version counts as sent', async () => {
    respond = fails;
    const sdk = await launch();
    disk.delete(STORAGE_KEYS.DEFERRED_LOOKUP_SENT);
    await sdk.reset();
    await tryEverything();
    expect(lookups).toHaveLength(1);
  });
});
