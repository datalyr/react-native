// The IPv4 note (iOS): when the answer of an install lookup asks for it, the SDK makes one
// request over IPv4 and puts what comes back in the event about that lookup, and in no other.
// The request itself is native code (tests/ios); here it is a stand-in, so nothing is contacted.

jest.mock('expo-modules-core', () => {
  const datalyrNative = {};
  return {
    datalyrNative,
    requireNativeModule: (name: string) => {
      if (name === 'DatalyrNative') return datalyrNative;
      throw new Error('not in this test');
    },
  };
});
jest.mock('@react-native-community/netinfo', () => ({
  default: { fetch: async () => ({ isConnected: true, isInternetReachable: true, type: 'wifi' }), addEventListener: () => () => {} },
}));
jest.mock('expo-application', () => ({
  nativeApplicationVersion: '1.0.0', nativeBuildVersion: '1',
  applicationId: 'com.datalyr.test', getInstallationTimeAsync: async () => new Date(0),
}), { virtual: true });
jest.mock('expo-device', () => ({
  modelName: 'iPhone 16 Pro', deviceName: 'Phone', manufacturer: 'Apple', osVersion: '18.1.1', isDevice: true,
}), { virtual: true });
jest.mock('expo-network', () => ({
  NetworkStateType: { WIFI: 'WIFI' },
  getNetworkStateAsync: async () => ({ type: 'WIFI', isConnected: true }),
}), { virtual: true });

import AsyncStorage from '@react-native-async-storage/async-storage';
import { DatalyrSDK } from '../src/datalyr-sdk';
import { DatalyrSDKExpo } from '../src/datalyr-sdk-expo';
import { attributionManager } from '../src/attribution';
import { canRequestIpNote, ipNoteAsk, ipNoteFrom, ipNoteLimit } from '../src/ip-note';
import { networkStatusManager } from '../src/network-status';
import { SDK_VERSION } from '../src/version';

const RN = require('react-native');
const { datalyrNative: mockNative } = require('expo-modules-core');
const START = Date.parse('2026-12-01T12:00:00Z');
const MINUTE = 60_000;
const real = { ...(AsyncStorage as any) };
const disk: Map<string, string> = real.__store;

const NOTE = 'v2.bm90ZQ.c2ln';
const ticket = (n: number | string = 1) => `t1.dGlja2V0${n}.c2ln`;
const asks = (more: Record<string, any> = {}) =>
  ({ found: false, reason: 'no_candidates', window_minutes: 180, install_alt_ip_shadow: true, install_alt_ip_ticket: ticket(), ...more });
const body = (token: any = NOTE) => JSON.stringify({ family: 'v4', token, bound: true });

let sent: any[] = [];
let lookups: any[] = [];
let requested: string[] = [];
let answers: Array<() => Promise<any>> = [];
let native: jest.Mock;
let att: number;
let appState: (state: string) => void;
let createSDK: () => any = () => new DatalyrSDK();
let logs: string[] = [];

const wait = (ms: number) => jest.advanceTimersByTimeAsync(ms);
const events = (name: string) => sent.filter((e) => e.event === name);
const misses = () => events('$attribution_match').map((e) => e.properties);
const notes = () => misses().map((p) => p.ip_v4_token);
const json = (value: any, status = 200) => ({ ok: status < 300, status, headers: { get: () => null }, json: async () => value });
/** The next lookups are answered like this, the last one again and again. */
const answer = (...values: any[]) => { answers = values.map((value) => async () => json(value)); };
const later = (value: any, ms: number) => () => new Promise((resolve) => { setTimeout(() => resolve(value), ms); });
const foreground = () => { appState('background'); appState('active'); };

const kill = () => {
  jest.clearAllTimers();
  networkStatusManager.destroy();
  Object.assign(attributionManager as any, { initialized: false, isFirstLaunch: false, installTimeMs: null });
  (attributionManager as any).lookupState.clear();
  ipNoteLimit.forget();
};
const start = (config: Record<string, any> = {}) => {
  const sdk = createSDK();
  const ready = sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false, ...config });
  return { sdk, ready };
};
const launch = async (config: Record<string, any> = {}) => {
  const { sdk } = start(config);
  await wait(1000);
  return sdk;
};

beforeEach(async () => {
  jest.useFakeTimers({ now: START });
  logs = [];
  for (const level of ['warn', 'log', 'error', 'info', 'debug'] as const) {
    jest.spyOn(console, level).mockImplementation((...args) => { logs.push(args.map((a) => (a instanceof Error ? `${a.stack}` : JSON.stringify(a))).join(' ')); });
  }
  jest.spyOn(RN.AppState, 'addEventListener').mockImplementation(((_: string, listener: any) => {
    appState = listener;
    return { remove() {} };
  }) as any);
  native = jest.fn(async () => body());
  for (const key of Object.keys(mockNative)) delete mockNative[key];
  Object.assign(mockNative, {
    getAdvertiserInfo: async () => ({ att_status: att, advertiser_tracking_enabled: att === 3 }),
    requestIPv4Note: (...args: any[]) => native(...args),
  });
  Object.assign(AsyncStorage, real);
  await real.clear();
  await attributionManager.clearAttributionData();
  kill();
  att = 0;
  sent = [];
  lookups = [];
  requested = [];
  answer({ found: false, reason: 'no_candidates' });
  createSDK = () => new DatalyrSDK();
  (globalThis as any).fetch = async (url: string, init: any) => {
    requested.push(url);
    const data = init?.body ? JSON.parse(init.body) : {};
    if (url.endsWith('/attribution/deferred-lookup')) {
      lookups.push(data);
      return (answers.length > 1 ? answers.shift()! : answers[0])();
    }
    if (data.event) sent.push(data);
    return json({});
  };
});
afterEach(() => {
  kill();
  Object.assign(AsyncStorage, real);
  RN.Platform.OS = 'ios';
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('what counts as being asked', () => {
  it('a miss, the flag and a well-formed ticket', () => {
    expect(ipNoteAsk(asks())).toEqual({ ticket: ticket(), host: null });
    const longest = `t1.${'a'.repeat(504)}.sig`;
    expect(longest).toHaveLength(511);
    expect(ipNoteAsk(asks({ install_alt_ip_ticket: `${longest}n` }))).not.toBeNull();
    expect(ipNoteAsk(asks({ install_alt_ip_ticket: `${longest}nn` }))).toBeNull();
    for (const bad of [undefined, null, '', 7, {}, 't1', 't1.', 't1.a', 't1..b', 't1.a.', 't1.a.b.c', 't2.a.b', 'T1.a.b', 'xt1.a.b', 't1.a b.c', 't1.a.b\n', 't1.a.b\r\nX: y']) {
      expect([bad, ipNoteAsk(asks({ install_alt_ip_ticket: bad }))]).toEqual([bad, null]);
    }
    for (const flag of [undefined, null, false, 'true', 1]) expect(ipNoteAsk(asks({ install_alt_ip_shadow: flag }))).toBeNull();
    for (const found of [true, undefined, null, 0]) expect(ipNoteAsk(asks({ found }))).toBeNull();
    for (const junk of [null, undefined, '', [], 5]) expect(ipNoteAsk(junk)).toBeNull();
  });

  it('a host that is named must be a plain lower-case name under datalyr.com', () => {
    for (const host of ['v4.datalyr.com', 'a-1.b.datalyr.com', `${'a'.repeat(88)}.datalyr.com`]) {
      expect(ipNoteAsk(asks({ install_alt_ip_host: host }))).toEqual({ ticket: ticket(), host });
    }
    for (const host of [
      '', null, 7, 'datalyr.com', '.datalyr.com', 'v4.datalyr.com:443', 'v4.datalyr.com/x', 'V4.datalyr.com', 'v4.DATALYR.com', 'v4.datalyr.com.',
      'datalyr.com.example.com', 'v4.datalyr.com.example.com', 'xdatalyr.com', 'user@v4.datalyr.com', 'https://v4.datalyr.com',
      ' v4.datalyr.com', 'v4.datalyr.com\n', 'v4..datalyr.com', 'v_4.datalyr.com', `${'a'.repeat(89)}.datalyr.com`,
    ]) {
      expect([host, ipNoteAsk(asks({ install_alt_ip_host: host }))]).toEqual([host, null]);
    }
  });

  it('only an anonymous id that can be a header value', () => {
    for (const id of ['anon_12345678', 'abcdefgh', 'A.b:c-d_9', 'a'.repeat(128)]) expect([id, canRequestIpNote(id)]).toEqual([id, true]);
    for (const id of ['', 'abcdefg', 'a'.repeat(129), 'anon 12345678', 'anon_12345678\n', 'anon_1234567é']) expect([id, canRequestIpNote(id)]).toEqual([id, false]);
  });

  it('only a v2. note of at most 512 characters is taken from the answer', () => {
    expect(ipNoteFrom(body())).toBe(NOTE);
    expect(ipNoteFrom(body(`v2.${'a'.repeat(505)}.sig`))).toHaveLength(512);
    for (const bad of ['v1.a.b', 'v3.a.b', 'v2.a', 'v2.a.b.c', 'v2.a.b\n', '', 7, null, `v2.${'a'.repeat(506)}.sig`]) {
      expect([bad, ipNoteFrom(body(bad))]).toEqual([bad, null]);
    }
    for (const bad of [null, undefined, '', 'not json', '<html>', 'null', '[]', '"v2.a.b"', '{}', { token: NOTE }]) {
      expect([bad, ipNoteFrom(bad)]).toEqual([bad, null]);
    }
  });
});

describe.each([['bare', () => new DatalyrSDK()], ['Expo', () => new DatalyrSDKExpo()]])('asked (%s)', (_, create) => {
  beforeEach(() => { createSDK = create; });

  it('one request with the ticket and the id of the lookup; the note is in the event, unchanged', async () => {
    answer(asks());
    const sdk = await launch();
    expect(native.mock.calls).toEqual([[ticket(), lookups[0].anonymous_id, null, `DatalyrSDK-ReactNative/${SDK_VERSION}`]]);
    expect(misses()).toHaveLength(1);
    expect(misses()[0]).toMatchObject({ matched: false, reason: 'no_candidates', match_window_minutes: 180, ip_v4_token: NOTE });
    expect(events('$attribution_match')[0].anonymousId).toBe(lookups[0].anonymous_id);
    expect(sdk.getAnonymousId()).toBe(lookups[0].anonymous_id);
    // In no other event, and stored nowhere.
    expect(JSON.stringify(sent.filter((e) => e.event !== '$attribution_match'))).not.toContain(NOTE);
    expect(sent.length).toBeGreaterThan(1);
    for (const secret of [NOTE, ticket()]) expect([...disk.values()].join()).not.toContain(secret);
  });

  it('native code without the function: no request, no error, the event at once', async () => {
    delete mockNative.requestIPv4Note;
    answer(asks());
    await launch();
    expect(misses()).toHaveLength(1);
    expect(notes()).toEqual([undefined]);
    expect(disk.has('@datalyr/ip_note_requests')).toBe(false);
    expect(logs.join()).not.toMatch(/requestIPv4Note|TypeError/);
  });
});

describe('asked', () => {
  it.each([
    ['no ask', { found: false, reason: 'no_candidates' }],
    ['an ask without a ticket', asks({ install_alt_ip_ticket: undefined })],
    ['a bad ticket', asks({ install_alt_ip_ticket: 'v1.a.b' })],
    ['a host that is not acceptable', asks({ install_alt_ip_host: 'v4.example.com' })],
    ['a match', { ...asks(), found: true, attribution: { visitor_id: 'web', fbclid: 'click' } }],
  ])('%s: no request', async (_, value) => {
    answer(value);
    await launch();
    expect(native).not.toHaveBeenCalled();
    expect(misses()).toHaveLength(1);
    expect(notes()).toEqual([undefined]);
  });

  it('an acceptable host is handed to the native code', async () => {
    answer(asks({ install_alt_ip_host: 'v4.datalyr.com' }));
    await launch();
    expect(native.mock.calls[0][2]).toBe('v4.datalyr.com');
    expect(notes()).toEqual([NOTE]);
  });

  it.each(['request_failed', 'no_web_traffic', 'att_not_authorized', 'something_new', undefined])('the reason %s is not looked at', async (reason) => {
    answer(asks({ reason }));
    await launch();
    expect(native).toHaveBeenCalledTimes(1);
    expect(misses().map((p) => [p.reason, p.ip_v4_token])).toEqual([[reason ?? 'no_candidates', NOTE]]);
  });

  it('an ask in an answer that is no 200: no request', async () => {
    answers = [async () => json(asks(), 503)];
    await launch();
    expect(native).not.toHaveBeenCalled();
  });

  it('Android: no request', async () => {
    RN.Platform.OS = 'android';
    answer(asks());
    expect(canRequestIpNote('anon_12345678')).toBe(false);
    await launch();
    expect(native).not.toHaveBeenCalled();
  });

  it('ipEchoHost is ignored: nothing is sent to it, and nothing changes', async () => {
    answer({ found: false, reason: 'no_candidates', install_alt_ip_shadow: true });
    await launch({ ipEchoHost: 'v4.example.com' });
    expect(requested.filter((url) => url.includes('v4.example.com') || url.includes('ip-echo'))).toEqual([]);
    expect(native).not.toHaveBeenCalled();
    expect(notes()).toEqual([undefined]);
  });

  it('app start does not wait for the note', async () => {
    native.mockImplementation(later(body(), 2500));
    answer(asks());
    let ready = false;
    void start().ready.then(() => { ready = true; });
    await wait(500);
    expect(native).toHaveBeenCalledTimes(1);
    expect(ready).toBe(true);
    expect(events('app_install')).toHaveLength(1);
    expect(misses()).toHaveLength(0);
    await wait(2500);
    expect(notes()).toEqual([NOTE]);
  });

  it.each([
    ['null', async () => null],
    ['an error', async () => { throw new Error('no'); }],
    ['an unusable body', async () => body('v1.a.b')],
  ])('the native code gives %s: the event goes out at once, without it', async (_, how) => {
    native.mockImplementation(how as any);
    answer(asks());
    await launch();
    expect(misses()).toHaveLength(1);
    expect(notes()).toEqual([undefined]);
    expect(disk.has('@datalyr/ip_note_used')).toBe(false);
  });

  it('no answer from the native code: the event goes out after 3 seconds, once', async () => {
    native.mockImplementation(later(body(), 3500));
    answer(asks());
    await launch(); // 1 s
    await wait(1900);
    expect(misses()).toHaveLength(0);
    await wait(200);
    expect(misses()).toHaveLength(1);
    await wait(MINUTE);
    expect(notes()).toEqual([undefined]);
  });

  it('storage that hangs does not hold the event longer, or start a request late', async () => {
    (AsyncStorage as any).getItem = (key: string) => (key === '@datalyr/ip_note_used' ? later(null, 10_000)() : real.getItem(key));
    answer(asks());
    await launch();
    await wait(2100);
    expect(misses()).toHaveLength(1);
    await wait(MINUTE);
    expect(native).not.toHaveBeenCalled();
  });

  it('neither the ticket nor the note is in a log line, with debug on', async () => {
    answer(asks());
    await launch({ debug: true });
    expect(notes()).toEqual([NOTE]);
    expect(logs.join('\n')).toContain('$attribution_match');
    for (const secret of [NOTE, ticket()]) expect(logs.join('\n')).not.toContain(secret);
  });
});

describe('how often', () => {
  const relaunch = async () => { kill(); await launch(); };

  it('once a note is in a stored event, never again, also after a relaunch', async () => {
    answer(asks({ install_alt_ip_ticket: ticket(1) }), asks({ install_alt_ip_ticket: ticket(2) }));
    await launch();
    await relaunch();
    expect(lookups).toHaveLength(2);
    expect(native).toHaveBeenCalledTimes(1);
    expect(notes()).toEqual([NOTE, undefined]);
  });

  it('after a failure a new ticket asks again', async () => {
    native.mockImplementationOnce(async () => null);
    answer(asks({ install_alt_ip_ticket: ticket(1) }), asks({ install_alt_ip_ticket: ticket(2) }));
    await launch();
    await relaunch();
    expect(native.mock.calls.map(([t]) => t)).toEqual([ticket(1), ticket(2)]);
    expect(notes()).toEqual([undefined, NOTE]);
  });

  it('the same ticket does not', async () => {
    att = 2;
    native.mockImplementation(async () => null);
    answer(asks({ reason: 'att_not_authorized' }), asks());
    await launch();
    att = 3;
    foreground();
    await wait(1000);
    expect(lookups).toHaveLength(2);
    expect(misses()).toHaveLength(2);
    expect(native).toHaveBeenCalledTimes(1);
  });

  it('never more than three requests, across launches', async () => {
    native.mockImplementation(async () => null);
    // This answer gives the attempt back, so every launch asks the lookup.
    answers = [async () => json(asks({ reason: 'att_not_authorized', install_alt_ip_ticket: ticket(lookups.length) }))];
    await launch();
    for (let i = 0; i < 4; i++) await relaunch();
    expect(lookups).toHaveLength(5);
    expect(misses()).toHaveLength(5);
    expect(native).toHaveBeenCalledTimes(3);
  });

  it('a request is counted before it starts: the app is closed during each one', async () => {
    answers = [async () => json(asks({ reason: 'att_not_authorized', install_alt_ip_ticket: ticket(lookups.length) }))];
    const counted: any[] = [];
    native.mockImplementation(() => { counted.push(disk.get('@datalyr/ip_note_requests')); return new Promise(() => {}); });
    await launch();
    for (let i = 0; i < 4; i++) await relaunch();
    expect(counted).toEqual(['1', '2', '3']);
  });

  it('a count that cannot be stored or read: no request', async () => {
    const failing = (name: 'getItem' | 'setItem') => {
      Object.assign(AsyncStorage, real);
      (AsyncStorage as any)[name] = (key: string, value: string) =>
        (key === '@datalyr/ip_note_requests' ? Promise.reject(new Error('full')) : real[name](key, value));
    };
    answer(asks());
    failing('setItem');
    await launch();
    failing('getItem');
    await relaunch();
    expect(misses()).toHaveLength(2);
    expect(native).not.toHaveBeenCalled();
  });

  it('"used" and the count also hold in memory, when storage loses them', async () => {
    att = 2;
    answers = [async () => json(asks({ reason: lookups.length === 1 ? 'att_not_authorized' : 'no_candidates', install_alt_ip_ticket: ticket(lookups.length) }))];
    const setItem = real.setItem;
    (AsyncStorage as any).setItem = (key: string, value: string) =>
      (key === '@datalyr/ip_note_used' ? Promise.reject(new Error('full')) : setItem(key, value));
    await launch();
    att = 3;
    foreground();
    await wait(1000);
    expect(lookups).toHaveLength(2);
    expect(native).toHaveBeenCalledTimes(1);
    expect(notes()).toEqual([NOTE, undefined]);

    ipNoteLimit.forget();
    for (let i = 0; i < 5; i++) {
      disk.delete('@datalyr/ip_note_requests');
      expect(await ipNoteLimit.take(ticket(`x${i}`))).toBe(i < 3);
    }
  });

  it('closed between the answer and the stored event: the next launch asks again', async () => {
    const setItem = real.setItem;
    let closed!: (error: Error) => void;
    const neverWritten = new Promise((_, reject) => { closed = reject; });
    (AsyncStorage as any).setItem = (key: string, value: string) => (value.includes(NOTE) ? neverWritten : setItem(key, value));
    answer(asks({ install_alt_ip_ticket: ticket(1) }), asks({ install_alt_ip_ticket: ticket(2) }));
    await launch();
    expect(native).toHaveBeenCalledTimes(1);
    expect(disk.has('@datalyr/ip_note_used')).toBe(false);
    Object.assign(AsyncStorage, real);
    kill();
    closed(new Error('closed'));
    await launch();
    expect(native).toHaveBeenCalledTimes(2);
    expect(disk.get('@datalyr/ip_note_used')).toBe('true');
  });

  it('an event that could not be stored does not count as used', async () => {
    const setItem = real.setItem;
    (AsyncStorage as any).setItem = (key: string, value: string) =>
      (value.includes(NOTE) ? Promise.reject(new Error('full')) : setItem(key, value));
    answer(asks());
    await launch();
    expect(native).toHaveBeenCalledTimes(1);
    expect(disk.has('@datalyr/ip_note_used')).toBe(false);
  });

  it('a new install starts anew', async () => {
    await ipNoteLimit.take(ticket());
    await ipNoteLimit.markUsed();
    await attributionManager.clearAttributionData();
    expect(await ipNoteLimit.take(ticket())).toBe(true);
  });
});

describe('only in the event of its own lookup', () => {
  it('two lookups close together: each event has its own note or none', async () => {
    att = 2;
    native.mockImplementation((t: string) => (t === ticket(1) ? later(body('v2.first.x'), 2500)() : later(null, 100)()));
    answer(asks({ reason: 'att_not_authorized', install_alt_ip_ticket: ticket(1) }), asks({ reason: 'no_web_traffic', install_alt_ip_ticket: ticket(2) }));
    await launch();
    att = 3;
    foreground();
    await wait(1000);
    expect(misses().map((p) => [p.reason, p.ip_v4_token])).toEqual([['no_web_traffic', undefined]]);
    await wait(2000);
    expect(misses().map((p) => [p.reason, p.ip_v4_token])).toEqual([['no_web_traffic', undefined], ['att_not_authorized', 'v2.first.x']]);
  });

  it('two notes in the air: only the first stored one is used', async () => {
    att = 2;
    native.mockImplementation((t: string) => later(body(t === ticket(1) ? 'v2.first.x' : 'v2.second.x'), t === ticket(1) ? 2500 : 100)());
    answer(asks({ reason: 'att_not_authorized', install_alt_ip_ticket: ticket(1) }), asks({ reason: 'no_web_traffic', install_alt_ip_ticket: ticket(2) }));
    await launch();
    att = 3;
    foreground();
    await wait(3000);
    expect(notes()).toEqual(['v2.second.x', undefined]);
  });

  it('a lookup that timed out has none; its retry brings its own', async () => {
    answers = [
      () => new Promise((_, reject) => { setTimeout(() => reject(new TypeError('Network request failed')), 100); }),
      async () => json(asks()),
    ];
    await launch();
    await wait(MINUTE);
    foreground();
    await wait(1000);
    expect(misses().map((p) => [p.reason, p.ip_v4_token])).toEqual([['request_failed', undefined], ['no_candidates', NOTE]]);
  });

  it.each([
    ['reset()', async (sdk: any) => { await sdk.reset(); }],
    ['reset() of a signed-in user', async (sdk: any) => { await sdk.identify('user_a'); await sdk.reset(); }],
    ['an account switch', async (sdk: any) => { await sdk.identify('user_a'); await sdk.identify('user_b'); }],
  ])('%s in between: the note is dropped, the event still goes out once', async (_, change) => {
    native.mockImplementation(later(body(), 2500));
    answer(asks());
    const sdk = await launch();
    await change(sdk);
    await sdk.track('later');
    await wait(3000);
    expect(misses()).toHaveLength(1);
    expect(JSON.stringify(sent)).not.toContain(NOTE);
    expect(disk.has('@datalyr/ip_note_used')).toBe(false);
  });

  it('reset() while the lookup is in the air: no request', async () => {
    answers = [later(json(asks()), 500) as any];
    const { sdk } = start();
    await wait(200);
    expect(lookups).toHaveLength(1);
    void sdk.reset();
    await wait(2000);
    expect(native).not.toHaveBeenCalled();
    expect(misses()).toHaveLength(1);
  });

  it('destroy() in between: the note is dropped, and the event goes out when the SDK is started again', async () => {
    native.mockImplementation(later(body(), 2500));
    answer(asks(), { found: false, reason: 'no_web_traffic' });
    const sdk = await launch();
    sdk.destroy();
    await wait(3000);
    void sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false });
    await wait(1000);
    expect(misses().map((p) => p.reason)).toContain('no_candidates');
    expect(JSON.stringify(sent)).not.toContain(NOTE);
  });

  it('destroy() and initialize() again before the note is there: it is dropped too', async () => {
    native.mockImplementation(later(body(), 2500));
    answer(asks(), { found: false, reason: 'no_web_traffic' });
    const sdk = await launch();
    sdk.destroy();
    void sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false });
    await wait(3000);
    expect(misses().map((p) => p.reason).sort()).toEqual(['no_candidates', 'no_web_traffic']);
    expect(JSON.stringify(sent)).not.toContain(NOTE);
    expect(disk.has('@datalyr/ip_note_used')).toBe(false);
  });

  it('destroy() and initialize() again while the lookup is in the air: no request', async () => {
    answers = [later(json(asks()), 500) as any, async () => json({ found: false, reason: 'no_web_traffic' })];
    const { sdk } = start();
    await wait(200);
    expect(lookups).toHaveLength(1);
    sdk.destroy();
    void sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false });
    await wait(2000);
    expect(native).not.toHaveBeenCalled();
  });

  it('a signed-in user logs out while two lookups wait for a note: both events are theirs', async () => {
    att = 2;
    native.mockImplementation(later(body(), 2500));
    answer(asks({ reason: 'att_not_authorized', install_alt_ip_ticket: ticket(1) }), asks({ reason: 'no_web_traffic', install_alt_ip_ticket: ticket(2) }));
    const sdk = await launch();
    await sdk.identify('user_a');
    att = 3;
    foreground();
    await wait(500);
    expect(native).toHaveBeenCalledTimes(2);
    expect(misses()).toHaveLength(0);
    await sdk.reset();
    await sdk.identify('user_b');
    await wait(3000);
    const [first] = lookups;
    expect(events('$attribution_match').map((e) => [e.properties.reason, e.anonymousId, e.userId]))
      // The ids as they were at each lookup: the first one was sent before the sign-in.
      .toEqual([['att_not_authorized', first.anonymous_id, undefined], ['no_web_traffic', first.anonymous_id, 'user_a']]);
    expect(notes()).toEqual([undefined, undefined]);
    expect(sdk.ipNoteAskers.size).toBe(0);
  });

  it('only the tracking permission changed, or the user signed in: the note is kept', async () => {
    native.mockImplementation(later(body(), 2500));
    answer(asks());
    const sdk = await launch();
    await sdk.identify('user_a');
    att = 2;
    await sdk.updateTrackingAuthorization(false);
    await wait(3000);
    expect(notes()).toEqual([NOTE]);
    expect(misses()[0].att_status).toBe(2);
  });
});

describe.each([['bare', () => new DatalyrSDK()], ['Expo', () => new DatalyrSDKExpo()]])('the lookup and its event (%s)', (_, create) => {
  it('name the phone in the same way, and the lookup always sends install_time', async () => {
    createSDK = create;
    answer(asks());
    await launch();
    const [lookup] = lookups;
    const [event] = misses();
    expect(lookup.platform).toBe('ios');
    expect(lookup.os_version).toBeTruthy();
    expect(lookup.timezone).toBeTruthy();
    expect(lookup.language).toBeTruthy();
    expect([event.platform, event.os_version, event.timezone, event.locale]).toEqual([lookup.platform, lookup.os_version, lookup.timezone, lookup.language]);
    if (lookup.device_model) expect(event.device_model).toBe(lookup.device_model);
    expect(lookup.install_time).toBe(new Date(JSON.parse(disk.get('@datalyr/first_launch_time')!)).toISOString());
  });
});
