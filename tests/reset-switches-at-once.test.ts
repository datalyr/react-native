// reset() and an account switch change the user, the three ids and the session at one moment:
// what was tracked before is the leaving user's, what follows is the next user's. Also when
// the app does not await reset(), during a slow start, and with slow storage.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { DatalyrSDK } from '../src/datalyr-sdk';
import { networkStatusManager } from '../src/network-status';
import { clearDeviceInfoCache } from '../src/utils';

const RN = require('react-native');
const DeviceInfo = require('react-native-device-info');
const START = Date.parse('2026-12-01T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const real = { ...(AsyncStorage as any) };
const disk: Map<string, string> = real.__store;

let sent: any[] = [];
let appState: (state: string) => void;
let lookup: Promise<any>;
const events = (name: string) => sent.filter((e) => e.event === name);
const wait = (ms: number) => jest.advanceTimersByTimeAsync(ms);
const kill = () => { jest.clearAllTimers(); networkStatusManager.destroy(); };
const slowStorage = (ms: number) => {
  for (const name of ['getItem', 'setItem', 'removeItem', 'multiRemove']) {
    (AsyncStorage as any)[name] = (...args: any[]) => new Promise((resolve) => {
      setTimeout(() => resolve(real[name](...args)), ms);
    });
  }
};
const launch = () => {
  const sdk = new DatalyrSDK();
  void sdk.initialize({ apiKey: 'dk_test' });
  return sdk;
};
/** A launch by user_a for 100 s, killed in the background, and the time a day later. */
const yesterday = async () => {
  const sdk = launch();
  await wait(1000);
  await sdk.identify('user_a');
  await wait(100_000);
  appState('background');
  await wait(100);
  kill();
  const { anonymousId, sessionId } = sdk.getStatus();
  jest.setSystemTime(START + DAY);
  sent = [];
  slowStorage(3);
  return { anonymousId, sessionId };
};
const signedIn = async () => {
  const sdk = launch();
  await wait(1000);
  await sdk.identify('user_a');
  await wait(1000);
  slowStorage(3);
  sent = [];
  const { anonymousId, sessionId } = sdk.getStatus();
  return { sdk, anonymousId, sessionId };
};

beforeEach(async () => {
  jest.useFakeTimers({ now: START });
  for (const level of ['warn', 'log', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => {});
  jest.spyOn(RN.AppState, 'addEventListener').mockImplementation(((_: string, listener: any) => {
    appState = listener;
    return { remove() {} };
  }) as any);
  clearDeviceInfoCache();
  await real.clear();
  sent = [];
  lookup = Promise.resolve({});
  (globalThis as any).fetch = async (url: string, init: any) => {
    const body = JSON.parse(init.body);
    if (body.event) sent.push(body);
    return { ok: true, status: 200, headers: { get: () => null }, json: () => (url.endsWith('/attribution/lookup') ? lookup : Promise.resolve({})) };
  };
});
afterEach(() => {
  kill();
  Object.assign(AsyncStorage, real);
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('during start-up', () => {
  it.each(['reset', 'switch'])('events tracked at launch stay with the user who leaves (%s, at any moment)', async (how) => {
    for (let at = 20; at <= 120; at += 10) {
      await real.clear();
      jest.setSystemTime(START);
      Object.assign(AsyncStorage, real);
      const { anonymousId } = await yesterday();
      const sdk = launch();
      await wait(1);
      for (const name of ['a', 'b', 'c']) void sdk.track(name);
      await wait(at);
      void (how === 'reset' ? sdk.reset() : sdk.identify('user_b'));
      await wait(8000);
      for (const name of ['a', 'b', 'c']) {
        expect([at, events(name).map((e) => [e.userId, e.anonymousId === anonymousId])]).toEqual([at, [['user_a', true]]]);
      }
      kill();
    }
  });

  it.each([0, 4, 8, 12, 16, 20])('reset() %i ms after initialize(): new ids, stored, and a session with a start', async (at) => {
    const last = await yesterday();
    const sdk = launch();
    await wait(at);
    void sdk.reset();
    await wait(5000);
    void sdk.track('after');
    await wait(1000);

    const [after] = events('after');
    expect(after.userId).toBeUndefined();
    expect(after.anonymousId).not.toBe(last.anonymousId);
    expect(after.anonymousId).toBe(disk.get('@datalyr/anonymous_id'));
    expect(after.context.session_id).toBe(disk.get('@datalyr/session_id'));
    expect(events('session_start').map((e) => [e.context.session_id, e.anonymousId])).toEqual([[after.context.session_id, after.anonymousId]]);
    expect(events('session_end').map((e) => [e.context.session_id, e.userId])).toEqual([[last.sessionId, 'user_a']]);
  });

  it('going to the background while the last session is reported does not make it a day long', async () => {
    const { sessionId } = await yesterday();
    clearDeviceInfoCache();
    jest.spyOn(DeviceInfo, 'getCarrier').mockImplementation(() => new Promise((resolve) => { setTimeout(() => resolve(''), 1500); }));
    launch();
    await wait(700);
    appState('background');
    await wait(100);
    kill();
    jest.setSystemTime(START + 2 * DAY);
    clearDeviceInfoCache();
    launch();
    await wait(8000);
    expect(events('session_end').filter((e) => e.context.session_id === sessionId).map((e) => e.properties.duration_seconds)).toEqual([101]);
  });
});

describe('not awaited', () => {
  it('reset(), identify(): $identify carries none of the ids of the user who left', async () => {
    const { sdk, anonymousId, sessionId } = await signedIn();
    void sdk.reset();
    void sdk.identify('user_b');
    void sdk.track('next');
    await wait(3000);
    for (const e of [events('$identify')[0], events('next')[0], events('session_start')[0]]) {
      expect([e.userId, e.anonymousId === anonymousId, e.context.session_id === sessionId]).toEqual(['user_b', false, false]);
    }
    expect(new Set([...events('$identify'), ...events('next')].map((e) => e.anonymousId)).size).toBe(1);
    expect(events('$identify')[0].properties.anonymous_id).toBe(events('next')[0].anonymousId);
  });

  it.each(['alias', 'identify'] as const)('%s(), reset(): the user stays logged out', async (call) => {
    const { sdk, anonymousId } = await signedIn();
    if (call === 'identify') { void sdk.reset(); await wait(500); sent = []; }
    void sdk[call]('account');
    void sdk.reset();
    await wait(3000);
    void sdk.track('later');
    await wait(1000);
    expect(events('later')[0].userId).toBeUndefined();
    expect(events('later')[0].anonymousId).not.toBe(anonymousId);
    expect(disk.get('@datalyr/user_id')).toBeUndefined();
    const [link] = events(call === 'alias' ? '$alias' : '$identify');
    expect(link.anonymousId).not.toBe(events('later')[0].anonymousId);
  });

  it('web attribution that arrives after reset() is not given to the next user', async () => {
    const { sdk } = await signedIn();
    let answer!: (value: any) => void;
    lookup = new Promise((resolve) => { answer = resolve; });
    void sdk.identify('user_a', { email: 'a@example.com' });
    await wait(500);
    void sdk.reset();
    await wait(500);
    answer({ found: true, attribution: { visitor_id: 'web', fbclid: 'click-of-a' } });
    await wait(500);
    expect(sdk.getAttributionData().fbclid).toBeUndefined();
  });

  it.each([0, 15, 35])('reset(), destroy() %i ms later: the next launch has a session with a start', async (at) => {
    const { sdk, sessionId } = await signedIn();
    void sdk.reset();
    await wait(at);
    sdk.destroy();
    await wait(3000);
    kill();
    const next = launch();
    await wait(3000);
    void next.track('x');
    await wait(1000);
    expect(events('session_start').map((e) => e.context.session_id)).toContain(events('x')[0].context.session_id);
    expect(events('session_end').filter((e) => e.context.session_id === sessionId)).toHaveLength(1);
  });
});

it('identify() and reset() at any moment of a launch leave nobody signed in', async () => {
  for (let at = 0; at <= 90; at += 6) {
    await real.clear();
    jest.setSystemTime(START);
    Object.assign(AsyncStorage, real);
    await yesterday();
    const sdk = launch();
    void sdk.identify('user_b');
    await wait(at);
    void sdk.reset();
    await wait(4000);
    expect([at, sdk.getStatus().currentUserId, disk.get('@datalyr/user_id')]).toEqual([at, undefined, undefined]);
    kill();
  }
});

it.each([0, 20, 40, 60])('reset(), guest id %i ms after initialize(): the guest is current', async (at) => {
  await yesterday();
  const sdk = launch();
  await wait(at);
  void sdk.reset();
  void sdk.identify('guest', {}, { provisional: true });
  await wait(4000);
  expect(sdk.getStatus().currentUserId).toBe('guest');
});

it('screen(), track(), reset(): both are the leaving user\'s, and count for their session', async () => {
  const { sdk, anonymousId, sessionId } = await signedIn();
  await wait(600_000);
  void sdk.screen('Account');
  void sdk.track('logout');
  void sdk.reset();
  await wait(3000);
  for (const e of [events('pageview')[0], events('logout')[0]]) {
    expect([e.userId, e.anonymousId, e.context.session_id]).toEqual(['user_a', anonymousId, sessionId]);
  }
  const [end] = events('session_end');
  expect(end.properties.pageviews).toBe(1);
  expect(end.properties.duration_seconds).toBeGreaterThan(600);
});

it('web attribution that is being stored at reset() is not given to the next user', async () => {
  for (let at = 0; at <= 60; at += 3) {
    await real.clear();
    Object.assign(AsyncStorage, real);
    lookup = Promise.resolve({ found: true, attribution: { visitor_id: 'web', fbclid: 'click-of-a' } });
    const { sdk, anonymousId } = await signedIn();
    void sdk.identify('user_a', { email: 'a@example.com' });
    await wait(at);
    void sdk.reset();
    await wait(3000);
    expect([at, events('$web_attribution_matched').filter((e) => e.anonymousId !== anonymousId)]).toEqual([at, []]);
    expect([at, sdk.getAttributionData().fbclid, disk.get('@datalyr/attribution_data') ?? '']).toEqual([at, undefined, expect.not.stringContaining('click-of-a')]);
    kill();
  }
});

it.each(['anonymous_id', 'visitor_id', 'session_id'])('reset() while %s cannot be stored: the next launch is not the user who left', async (key) => {
  const { sdk } = await signedIn();
  const left = ['anonymous_id', 'visitor_id', 'session_id'].map((name) => disk.get(`@datalyr/${name}`));
  const { setItem } = AsyncStorage as any;
  (AsyncStorage as any).setItem = (name: string, value: string) =>
    (name === `@datalyr/${key}` ? Promise.reject(new Error('full')) : setItem(name, value));
  void sdk.reset();
  await wait(3000);
  kill();
  (AsyncStorage as any).setItem = setItem;
  const next = launch();
  await wait(3000);
  const { anonymousId, visitorId, sessionId } = next.getStatus();
  for (const id of [anonymousId, visitorId, sessionId]) expect(left).not.toContain(id);
});

it('destroy(), initialize(), reset(): the ad click of the user who left stays with them', async () => {
  for (let at = 0; at <= 60; at += 1) {
    await real.clear();
    Object.assign(AsyncStorage, real);
    const { sdk } = await signedIn();
    void sdk.setAttributionData({ fbclid: 'click-of-a' });
    await wait(200);
    sdk.destroy();
    await wait(500);
    void sdk.initialize({ apiKey: 'dk_test' });
    await wait(at);
    void sdk.reset();
    await wait(4000);
    expect([at, sdk.getAttributionData().fbclid]).toEqual([at, undefined]);
    kill();
  }
});

it('an event tracked by the app on its return, before our own "active" event, does not add the time away', async () => {
  const { sdk, sessionId } = await signedIn();
  appState('background');
  await wait(DAY);
  void sdk.track('app_opened');
  appState('active');
  await wait(3000);
  const [end] = events('session_end');
  expect([end.context.session_id, end.properties.duration_seconds]).toEqual([sessionId, 2]);
});

it.each([10, 5 * 60_000])('a link or push %i ms before the return after a day does not continue the old session', async (before) => {
  jest.setSystemTime(START + (before + 1) * 30 * DAY); // later than any other test: the SDK remembers its last save
  const { sdk, sessionId } = await signedIn();
  appState('background');
  await wait(DAY);
  void sdk.track('push_opened');
  await wait(before);
  appState('active');
  await wait(3000);
  void sdk.track('browse');
  await wait(1000);
  expect(events('session_end').map((e) => [e.context.session_id, e.properties.duration_seconds])).toEqual([[sessionId, 2]]);
  expect(events('session_start').map((e) => e.context.session_id)).toEqual([events('browse')[0].context.session_id]);
  expect(events('browse')[0].context.session_id).not.toBe(sessionId);
});

it('back for only a moment, then a day away: the session does not last that day', async () => {
  const { sdk, sessionId } = await signedIn();
  appState('background');
  await wait(1000);
  appState('active');
  await wait(2);
  appState('background');
  await wait(DAY);
  appState('active');
  await wait(2);
  appState('background');
  await wait(DAY);
  void sdk.track('app_opened');
  appState('active');
  await wait(3000);
  const ends = events('session_end').filter((e) => e.context.session_id === sessionId);
  expect(ends.map((e) => e.properties.duration_seconds)).toEqual([3]);
});

it('left again while the return is still handled: the session does not last until the next return', async () => {
  const { sdk } = await signedIn();
  appState('background');
  await wait(DAY);
  appState('active');
  await wait(14);
  appState('background');
  await wait(DAY);
  void sdk.track('app_opened');
  await wait(10);
  appState('active');
  await wait(3000);
  expect(Math.max(...events('session_end').map((e) => e.properties.duration_seconds))).toBeLessThan(10);
  expect(new Set(events('session_start').map((e) => e.eventId)).size).toBe(2);
});

it('a shorter sessionTimeoutMs: each session has a start that counts', async () => {
  const sdk = new DatalyrSDK();
  void sdk.initialize({ apiKey: 'dk_test', autoEventConfig: { sessionTimeoutMs: 5 * 60_000 } } as any);
  await wait(1000);
  appState('background');
  await wait(10 * 60_000);
  appState('active');
  await wait(1000);
  expect(new Set(events('session_start').map((e) => e.eventId)).size).toBe(2);
  expect(events('session_end')).toHaveLength(1);
});

it('forty quiet minutes with the app open still count', async () => {
  const { sdk } = await signedIn();
  await wait(40 * 60_000);
  void sdk.track('watched');
  void sdk.reset();
  await wait(1000);
  expect(events('session_end')[0].properties.duration_seconds).toBeGreaterThanOrEqual(2400);
});

it('identify() before initialize() sends the real anonymous id', async () => {
  const sdk = new DatalyrSDK();
  await sdk.identify('user_a');
  void sdk.initialize({ apiKey: 'dk_test' });
  await wait(2000);
  const [identify] = events('$identify');
  expect(identify.properties.anonymous_id).toBe(identify.anonymousId);
});
