// A system service that never answers must not keep the SDK from starting: until
// initialize() has finished, events are only held in memory (at most 50).
import AsyncStorage from '@react-native-async-storage/async-storage';
import { DatalyrSDK } from '../src/datalyr-sdk';
import { attributionManager } from '../src/attribution';
import { AdvertiserInfoBridge, InstallSignalsBridge } from '../src/native/DatalyrNativeBridge';
import { SKAdNetworkBridge } from '../src/native/SKAdNetworkBridge';
import { appleSearchAdsIntegration, playInstallReferrerIntegration } from '../src/integrations';
import { networkStatusManager } from '../src/network-status';

const RN = require('react-native');
const never = () => new Promise<any>(() => {});
let sent: any[];
let sdk: DatalyrSDK;

beforeEach(async () => {
  jest.useFakeTimers();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  await (AsyncStorage as any).clear();
  sent = [];
  (global as any).fetch = async (_url: string, init: any) => {
    sent.push(JSON.parse(init.body));
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
  };
  sdk = new DatalyrSDK();
});
afterEach(async () => {
  sdk.destroy();
  networkStatusManager.destroy();
  (playInstallReferrerIntegration as any).referrerData = null;
  await attributionManager.clearAttributionData();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it.each([
  ['Play install referrer', () => jest.spyOn(playInstallReferrerIntegration, 'initialize').mockImplementation(never)],
  ['Apple Search Ads', () => jest.spyOn(appleSearchAdsIntegration, 'initialize').mockImplementation(never)],
  ['network status', () => jest.spyOn(networkStatusManager, 'initialize').mockImplementation(never)],
  ['SKAdNetwork registration', () => jest.spyOn(SKAdNetworkBridge, 'registerForAttribution').mockImplementation(never)],
  ['advertising id', () => jest.spyOn(AdvertiserInfoBridge, 'getAdvertiserInfo').mockImplementation(never)],
  ['install signals', () => jest.spyOn(InstallSignalsBridge, 'getInstallSignals').mockImplementation(never)],
  ['initial link', () => jest.spyOn(RN.Linking, 'getInitialURL').mockImplementation(never)],
])('%s never answers: the SDK still starts and sends', async (_name, breakIt) => {
  breakIt();
  let started = false;
  void sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false }).then(() => { started = true; });
  void sdk.track('purchase', { value: 5 });
  await jest.advanceTimersByTimeAsync(30_000);
  expect(started).toBe(true);
  expect(sent.map((e) => e.event)).toContain('purchase');
});

it('destroy() during a slow start is final, and a new start sends app_install once', async () => {
  let release = () => {};
  const slow = jest.spyOn(playInstallReferrerIntegration, 'initialize')
    .mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
  void sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false });
  await jest.advanceTimersByTimeAsync(1000);
  sdk.destroy();
  release();
  await jest.advanceTimersByTimeAsync(1000);
  expect(sdk.getStatus().initialized).toBe(false);

  void sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false });
  await jest.advanceTimersByTimeAsync(1000);
  sdk.destroy();
  slow.mockImplementation(async () => {});
  await sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false });
  release();
  await jest.advanceTimersByTimeAsync(1000);
  expect(sdk.getStatus().initialized).toBe(true);
  expect(sent.filter((e) => e.event === 'app_install')).toHaveLength(1);
});

it('an advertising id that arrives late is used from then on', async () => {
  jest.spyOn(AdvertiserInfoBridge, 'getAdvertiserInfo').mockImplementation(
    () => new Promise((resolve) => { setTimeout(() => resolve({ gaid: 'late-id', att_status: 3, advertiser_tracking_enabled: true } as any), 15_000); }));
  void sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false });
  await jest.advanceTimersByTimeAsync(20_000);
  await sdk.track('click');
  await jest.advanceTimersByTimeAsync(100);
  expect(sent.find((e) => e.event === 'click').properties.gaid).toBe('late-id');
});

it('an organic Play referrer adds nothing to a stored ad', async () => {
  void sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false });
  await jest.advanceTimersByTimeAsync(1000);
  await sdk.setAttributionData({ gbraid: 'from_link', utm_campaign: 'spring' });
  (playInstallReferrerIntegration as any).referrerData = { referrerUrl: 'utm_medium=organic', utmMedium: 'organic' };
  await sdk.track('click');
  await jest.advanceTimersByTimeAsync(100);
  const { properties } = sent.find((e) => e.event === 'click');
  expect(properties).toMatchObject({ gbraid: 'from_link', utm_campaign: 'spring' });
  expect(properties.utm_medium).toBeUndefined();
});

it('iOS: a first tracking status that never comes does not stop sending', async () => {
  const { OS } = RN.Platform;
  RN.Platform.OS = 'ios';
  let reads = 0;
  const allowed = { idfa: 'IDFA', att_status: 3, att_status_at_process_start: 3, advertiser_tracking_enabled: true };
  const native: Record<string, unknown> = { getAdvertiserInfo: () => (reads++ === 0 ? never() : Promise.resolve(allowed)) };
  let phone: DatalyrSDK;
  jest.isolateModules(() => {
    jest.doMock('expo-modules-core', () => ({
      requireNativeModule: () => new Proxy(native, { get: (module, name: string) => (name === 'then' ? undefined : module[name] ?? (async () => null)) }),
    }));
    phone = new (require('../src/datalyr-sdk').DatalyrSDK)();
  });
  try {
    void phone!.initialize({ apiKey: 'dk_test', enableAutoEvents: false });
    await jest.advanceTimersByTimeAsync(15_000);
    void phone!.track('purchase');
    await jest.advanceTimersByTimeAsync(15_000);
    expect(sent.map((e) => e.event)).toContain('purchase');
  } finally {
    phone!.destroy();
    jest.dontMock('expo-modules-core');
    RN.Platform.OS = OS;
  }
});
