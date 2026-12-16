// Install signals on the deferred web→app lookup (iOS path), mirroring the iOS SDK:
// - the IP echo: with `ipEchoHost` set and the lookup's miss answer carrying
//   `install_alt_ip_shadow: true`, one background GET per install for a signed IPv4 token,
//   attached to the `$attribution_match` miss event as `ip_v4_token`; never after an ATT
//   refusal, never on a match, never inside initialize();
// - `install_time` on the first lookup and on every retry;
// - `appAccountToken()`: the UUID in the install's anonymous id;
// - `deferredLookupTimeoutRetry` (default off): one background retry of a first-hour timeout.

jest.mock('expo-application', () => ({
  nativeApplicationVersion: '1.0.0',
  nativeBuildVersion: '1',
  applicationId: 'com.example.test',
  getInstallationTimeAsync: async () => new Date(0),
}), { virtual: true });

jest.mock('expo-device', () => ({
  modelName: 'Test Device',
  deviceName: 'Test Device',
  manufacturer: 'Test',
  osVersion: '17.0',
  isDevice: true,
}), { virtual: true });

jest.mock('expo-network', () => ({
  NetworkStateType: { WIFI: 'WIFI' },
  getNetworkStateAsync: async () => ({ type: 'WIFI', isConnected: true }),
}), { virtual: true });

import AsyncStorage from '@react-native-async-storage/async-storage';
import { DatalyrSDK } from '../src/datalyr-sdk';
import { DatalyrSDKExpo } from '../src/datalyr-sdk-expo';
import { attributionManager } from '../src/attribution';
import { journeyManager } from '../src/journey';
import { DEFERRED_LOOKUP_TIMEOUT_MS } from '../src/deferred-lookup-request';
import {
  IP_ECHO_TIMEOUT_MS,
  appAccountTokenFromAnonymousId,
  installTimeString,
  ipEchoUrl,
  ipV4TokenFromEchoBody,
  shouldFetchIpEchoToken,
  shouldRetryAfterTimeout,
} from '../src/install-signals';

const DEFERRED_URL = 'https://api.datalyr.com/attribution/deferred-lookup';
const ECHO_HOST = 'v4.example.com';
const ECHO_URL = `https://${ECHO_HOST}/attribution/ip-echo`;
const TOKEN = 'v1.dGVzdA.c2ln';

const variants: Array<[string, () => any]> = [
  ['bare React Native', () => new DatalyrSDK()],
  ['Expo', () => new DatalyrSDKExpo()],
];

let deferredBodies: any[] = [];
let echoCalls: any[] = [];
let respond: (init: any) => Promise<any>;
let echoRespond: (init: any) => Promise<any>;
let trackedEvents: Array<{ name: string; data: any }> = [];

const json = (body: any, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

const installFetchMock = () => {
  (globalThis as any).fetch = async (url: string, init?: any) => {
    if (typeof url === 'string' && url.startsWith(DEFERRED_URL)) {
      deferredBodies.push(JSON.parse(init?.body ?? '{}'));
      return respond(init);
    }
    if (typeof url === 'string' && url.startsWith(`https://${ECHO_HOST}`)) {
      echoCalls.push({ url, init });
      return echoRespond(init);
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
};

const initSDK = async (sdk: any, extra: Record<string, any> = {}) => {
  const realTrack = sdk.track.bind(sdk);
  sdk.track = async (name: string, data?: any) => {
    trackedEvents.push({ name, data });
    return realTrack(name, data);
  };
  await sdk.initialize({
    apiKey: 'test_key_not_real',
    flushInterval: 999999,
    enableAutoEvents: false,
    enableWebToAppAttribution: false,
    ...extra,
  });
};

/** Run one launch: initialize, wait for the background work, destroy. */
const launch = async (createSDK: () => any, extra: Record<string, any> = {}) => {
  const sdk = createSDK();
  try {
    await initSDK(sdk, extra);
    await (sdk as any).ipEchoMissTask;
    await (sdk as any).timeoutRetryTask;
  } finally {
    sdk.destroy();
  }
  return sdk;
};

const relaunch = () => {
  (attributionManager as any).initialized = false;
  (attributionManager as any).isFirstLaunch = false;
  (attributionManager as any).installTimeMs = null;
  const { networkStatusManager } = require('../src/network-status');
  networkStatusManager.destroy();
};

const matchEvents = () => trackedEvents.filter((e) => e.name === '$attribution_match');

const MISS_WITH_ASK = { found: false, reason: 'no_candidates', window_minutes: 180, install_alt_ip_shadow: true };

beforeEach(async () => {
  await (AsyncStorage as any).clear();
  const { networkStatusManager } = require('../src/network-status');
  networkStatusManager.destroy();
  await attributionManager.clearAttributionData();
  (attributionManager as any).initialized = false;
  (attributionManager as any).isFirstLaunch = false;
  await journeyManager.clearJourney();
  deferredBodies = [];
  echoCalls = [];
  trackedEvents = [];
  respond = async () => json({ found: false });
  echoRespond = async () => json({ family: 'v4', token: TOKEN });
  installFetchMock();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('install-signals helpers', () => {
  it('ipEchoUrl takes a bare hostname only', () => {
    expect(ipEchoUrl(ECHO_HOST)).toBe(ECHO_URL);
    expect(ipEchoUrl(`  ${ECHO_HOST} `)).toBe(ECHO_URL);
    for (const bad of [undefined, null, '', '   ', 'https://v4.example.com', 'v4.example.com/x', 'v4.example.com:443',
      'user@v4.example.com', 'localhost', '.example.com', '-a.example.com', 'v4 .example.com']) {
      expect(ipEchoUrl(bad as any)).toBeNull();
    }
  });

  it('shouldFetchIpEchoToken: host set, a miss that is not att_not_authorized, and the ask', () => {
    expect(shouldFetchIpEchoToken(MISS_WITH_ASK, ECHO_HOST)).toBe(true);
    expect(shouldFetchIpEchoToken({ found: false, install_alt_ip_shadow: true }, ECHO_HOST)).toBe(true);
    expect(shouldFetchIpEchoToken(MISS_WITH_ASK, undefined)).toBe(false);
    expect(shouldFetchIpEchoToken(MISS_WITH_ASK, '')).toBe(false);
    expect(shouldFetchIpEchoToken({ ...MISS_WITH_ASK, install_alt_ip_shadow: undefined }, ECHO_HOST)).toBe(false);
    expect(shouldFetchIpEchoToken({ ...MISS_WITH_ASK, install_alt_ip_shadow: 'true' }, ECHO_HOST)).toBe(false);
    expect(shouldFetchIpEchoToken({ ...MISS_WITH_ASK, reason: 'att_not_authorized' }, ECHO_HOST)).toBe(false);
    expect(shouldFetchIpEchoToken({ ...MISS_WITH_ASK, found: true }, ECHO_HOST)).toBe(false);
    expect(shouldFetchIpEchoToken(null, ECHO_HOST)).toBe(false);
  });

  it('ipV4TokenFromEchoBody: family v4 and a v1. token of at most 512 characters', () => {
    expect(ipV4TokenFromEchoBody({ family: 'v4', token: TOKEN })).toBe(TOKEN);
    expect(ipV4TokenFromEchoBody({ family: 'v6', token: TOKEN })).toBeNull();
    expect(ipV4TokenFromEchoBody({ family: 'v4', token: 'v2.x' })).toBeNull();
    expect(ipV4TokenFromEchoBody({ family: 'v4', token: 'v1.' + 'a'.repeat(510) })).toBeNull();
    expect(ipV4TokenFromEchoBody({ family: 'v4', token: 7 })).toBeNull();
    expect(ipV4TokenFromEchoBody(null)).toBeNull();
  });

  it('installTimeString is ISO 8601 UTC with milliseconds', () => {
    expect(installTimeString(Date.parse('2026-12-14T12:00:00.000Z'))).toBe('2026-12-14T12:00:00.000Z');
    expect(installTimeString(null)).toBeUndefined();
    expect(installTimeString(NaN)).toBeUndefined();
  });

  it('appAccountTokenFromAnonymousId: the UUID in anon_<UUID>, lower case, else null', () => {
    expect(appAccountTokenFromAnonymousId('anon_2B6F0C1E-1111-4222-8333-444455556666')).toBe('2b6f0c1e-1111-4222-8333-444455556666');
    expect(appAccountTokenFromAnonymousId('2b6f0c1e-1111-4222-8333-444455556666')).toBeNull();
    expect(appAccountTokenFromAnonymousId('anon_not-a-uuid')).toBeNull();
    expect(appAccountTokenFromAnonymousId(undefined)).toBeNull();
  });

  it('shouldRetryAfterTimeout: a timeout inside the first hour only', () => {
    expect(shouldRetryAfterTimeout('timeout', 5)).toBe(true);
    expect(shouldRetryAfterTimeout('timeout', 60)).toBe(false);
    expect(shouldRetryAfterTimeout('timeout', null)).toBe(false);
    expect(shouldRetryAfterTimeout('network', 5)).toBe(false);
  });
});

for (const [variant, createSDK] of variants) {
  describe(`${variant} — install signals`, () => {
    it('default config: no install_time on the lookup or its retry', async () => {
      respond = async () => { throw new Error('Network request failed'); };
      await launch(createSDK);
      relaunch();
      await launch(createSDK);
      expect(deferredBodies).toHaveLength(2);
      for (const body of deferredBodies) expect(body).not.toHaveProperty('install_time');
    });

    it('ipEchoHost set: sends install_time (ISO UTC, ms) on the first lookup and on a later-launch retry', async () => {
      respond = async () => { throw new Error('Network request failed'); };
      await launch(createSDK, { ipEchoHost: ECHO_HOST });
      relaunch();
      await launch(createSDK, { ipEchoHost: ECHO_HOST });
      expect(deferredBodies).toHaveLength(2);
      const stored = JSON.parse((await AsyncStorage.getItem('@datalyr/first_launch_time')) as string);
      for (const body of deferredBodies) {
        expect(body.install_time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        expect(body.install_time).toBe(new Date(stored).toISOString());
      }
    });

    it('echo off by default: an answer with the ask makes no echo request and the miss has no token', async () => {
      respond = async () => json(MISS_WITH_ASK);
      await launch(createSDK);
      expect(echoCalls).toHaveLength(0);
      const misses = matchEvents();
      expect(misses).toHaveLength(1);
      expect(misses[0].data.ip_v4_token).toBeUndefined();
    });

    it('host set but the answer does not ask: no echo request', async () => {
      respond = async () => json({ found: false, reason: 'no_candidates' });
      await launch(createSDK, { ipEchoHost: ECHO_HOST });
      expect(echoCalls).toHaveLength(0);
      expect(matchEvents()[0].data.ip_v4_token).toBeUndefined();
    });

    it('host set and the miss asks: one GET, no key or id sent, the miss event carries ip_v4_token; once per install', async () => {
      respond = async () => json(MISS_WITH_ASK);
      await launch(createSDK, { ipEchoHost: ECHO_HOST });
      expect(echoCalls).toHaveLength(1);
      expect(echoCalls[0].url).toBe(ECHO_URL);
      expect(echoCalls[0].init.method).toBe('GET');
      expect(JSON.stringify(echoCalls[0].init.headers || {})).not.toMatch(/X-Datalyr-API-Key|anon_/i);
      expect(echoCalls[0].init.body).toBeUndefined();
      const misses = matchEvents();
      expect(misses).toHaveLength(1);
      expect(misses[0].data.matched).toBe(false);
      expect(misses[0].data.reason).toBe('no_candidates');
      expect(misses[0].data.ip_v4_token).toBe(TOKEN);
      expect(misses[0].data.match_window_minutes).toBe(180);

      // The fresh no_candidates stays eligible: a later launch asks the lookup again,
      // but never the echo.
      relaunch();
      trackedEvents = [];
      await launch(createSDK, { ipEchoHost: ECHO_HOST });
      expect(deferredBodies.length).toBeGreaterThanOrEqual(2);
      expect(echoCalls).toHaveLength(1);
      expect(matchEvents()[0].data.ip_v4_token).toBeUndefined();
    });

    it('echo route off (404) or junk: the miss is sent without a token', async () => {
      respond = async () => json(MISS_WITH_ASK);
      echoRespond = async () => json({ error: 'not found' }, 404);
      await launch(createSDK, { ipEchoHost: ECHO_HOST });
      expect(echoCalls).toHaveLength(1);
      const misses = matchEvents();
      expect(misses).toHaveLength(1);
      expect(misses[0].data.ip_v4_token).toBeUndefined();
    });

    it('a hanging echo: initialize() does not wait; the miss is sent without a token after the 3 s limit', async () => {
      const realSetTimeout = global.setTimeout;
      jest.spyOn(global, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...args: any[]) =>
        realSetTimeout(fn, ms === IP_ECHO_TIMEOUT_MS ? 30 : ms, ...args)) as any);
      expect(IP_ECHO_TIMEOUT_MS).toBe(3000);
      respond = async () => json(MISS_WITH_ASK);
      echoRespond = (init: any) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          const e = new Error('Aborted'); (e as any).name = 'AbortError'; reject(e);
        });
      });
      const sdk = createSDK();
      try {
        await initSDK(sdk, { ipEchoHost: ECHO_HOST });
        // initialize() has returned while the echo is still open: no miss event yet.
        expect(echoCalls).toHaveLength(1);
        expect(matchEvents()).toHaveLength(0);
        await (sdk as any).ipEchoMissTask;
      } finally {
        sdk.destroy();
      }
      const misses = matchEvents();
      expect(misses).toHaveLength(1);
      expect(misses[0].data.ip_v4_token).toBeUndefined();
    });

    it('never after an ATT refusal, never on a match', async () => {
      respond = async () => json({ found: false, reason: 'att_not_authorized', install_alt_ip_shadow: true });
      await launch(createSDK, { ipEchoHost: ECHO_HOST });
      expect(echoCalls).toHaveLength(0);

      await (AsyncStorage as any).clear();
      relaunch();
      respond = async () => json({
        found: true,
        install_alt_ip_shadow: true,
        attribution: { visitor_id: 'web_v1', fbclid: 'fb1', match_candidates: 1, match_window_minutes: 180 },
      });
      await launch(createSDK, { ipEchoHost: ECHO_HOST });
      expect(echoCalls).toHaveLength(0);
    });

    it('appAccountToken() is the UUID in the anonymous id', async () => {
      const sdk = createSDK();
      try {
        await initSDK(sdk);
        const anon = sdk.getAnonymousId();
        expect(anon.startsWith('anon_')).toBe(true);
        expect(sdk.appAccountToken()).toBe(anon.slice(5).toLowerCase());
      } finally {
        sdk.destroy();
      }
    });

    describe('first-hour timeout retry', () => {
      const hang = () => {
        const realSetTimeout = global.setTimeout;
        jest.spyOn(global, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...args: any[]) =>
          realSetTimeout(fn, ms === DEFERRED_LOOKUP_TIMEOUT_MS ? 20 : ms, ...args)) as any);
        let calls = 0;
        respond = (init: any) => {
          calls += 1;
          if (calls > 1) return Promise.resolve(json({ found: false, reason: 'no_web_traffic' }));
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const e = new Error('Aborted'); (e as any).name = 'AbortError'; reject(e);
            });
          });
        };
      };

      it('off by default: a timeout waits for a later launch', async () => {
        hang();
        await launch(createSDK);
        expect(deferredBodies).toHaveLength(1);
      });

      it('on: one background retry after app_install, spending no attempt, marked timeout_retry', async () => {
        hang();
        await launch(createSDK, { deferredLookupTimeoutRetry: true, ipEchoHost: ECHO_HOST });
        expect(deferredBodies).toHaveLength(2);
        expect(deferredBodies[0].install_time).toEqual(expect.any(String));
        expect(deferredBodies[1].install_time).toBe(deferredBodies[0].install_time);
        const names = trackedEvents.map((e) => e.name);
        expect(names.indexOf('app_install')).toBeGreaterThanOrEqual(0);
        const outcomes = matchEvents();
        expect(outcomes).toHaveLength(2);
        expect(outcomes[0].data.error_class).toBe('timeout');
        expect(outcomes[0].data.timeout_retry).toBeUndefined();
        expect(outcomes[1].data.reason).toBe('no_web_traffic');
        expect(outcomes[1].data.timeout_retry).toBe(true);
        expect(names.indexOf('app_install')).toBeLessThan(trackedEvents.indexOf(outcomes[1]));
        expect(JSON.parse((await AsyncStorage.getItem('@datalyr/deferred_lookup_attempts')) as string)).toBe(1);
      });

      it('on, but past the first hour: no retry', async () => {
        const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
        await AsyncStorage.setItem('@datalyr/first_launch_time', JSON.stringify(twoHoursAgo));
        await AsyncStorage.setItem('@datalyr/visitor_id', 'visitor_from_earlier_launch');
        await attributionManager.detectInstall();
        hang();
        await launch(createSDK, { deferredLookupTimeoutRetry: true });
        expect(deferredBodies).toHaveLength(1);
      });
    });
  });
}
