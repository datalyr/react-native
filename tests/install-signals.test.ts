// Install signals on the deferred web→app lookup (iOS path), mirroring the iOS SDK:
// - `install_time` on the first lookup and on every retry;
// - `appAccountToken()`: the UUID in the install's anonymous id;
// - `deferredLookupTimeoutRetry` (on unless false): one background retry of a first-hour timeout.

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
  appAccountTokenFromAnonymousId,
  installTimeString,
  shouldRetryAfterTimeout,
} from '../src/install-signals';

const DEFERRED_URL = 'https://api.datalyr.com/attribution/deferred-lookup';

const variants: Array<[string, () => any]> = [
  ['bare React Native', () => new DatalyrSDK()],
  ['Expo', () => new DatalyrSDKExpo()],
];

let deferredBodies: any[] = [];
let respond: (init: any) => Promise<any>;
let trackedEvents: Array<{ name: string; data: any }> = [];

const json = (body: any, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

const installFetchMock = () => {
  (globalThis as any).fetch = async (url: string, init?: any) => {
    if (typeof url === 'string' && url.startsWith(DEFERRED_URL)) {
      deferredBodies.push(JSON.parse(init?.body ?? '{}'));
      return respond(init);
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

beforeEach(async () => {
  await (AsyncStorage as any).clear();
  const { networkStatusManager } = require('../src/network-status');
  networkStatusManager.destroy();
  await attributionManager.clearAttributionData();
  (attributionManager as any).initialized = false;
  (attributionManager as any).isFirstLaunch = false;
  await journeyManager.clearJourney();
  deferredBodies = [];
  trackedEvents = [];
  respond = async () => json({ found: false });
  installFetchMock();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('install-signals helpers', () => {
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
    it('sends install_time (ISO UTC, ms) on the first lookup and on a later-launch retry', async () => {
      respond = async () => { throw new Error('Network request failed'); };
      await launch(createSDK);
      relaunch();
      await launch(createSDK);
      expect(deferredBodies).toHaveLength(2);
      const stored = JSON.parse((await AsyncStorage.getItem('@datalyr/first_launch_time')) as string);
      for (const body of deferredBodies) {
        expect(body.install_time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        expect(body.install_time).toBe(new Date(stored).toISOString());
      }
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

      it('false: a timeout waits for a later try', async () => {
        hang();
        await launch(createSDK, { deferredLookupTimeoutRetry: false });
        expect(deferredBodies).toHaveLength(1);
      });

      it('on by default: one background retry after app_install, spending no attempt, marked timeout_retry', async () => {
        hang();
        await launch(createSDK);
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
        await launch(createSDK);
        expect(deferredBodies).toHaveLength(1);
      });
    });
  });
}
