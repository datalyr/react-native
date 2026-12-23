// A property that cannot be written as JSON (an Error or press event with a circular link,
// a BigInt) must cost only itself: not its event, and never the events after it.
jest.mock('expo-application', () => ({
  nativeApplicationVersion: '1.0.0',
  nativeBuildVersion: '1',
  applicationId: 'com.datalyr.test',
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
  NetworkStateType: { WIFI: 'WIFI', CELLULAR: 'CELLULAR', ETHERNET: 'ETHERNET', BLUETOOTH: 'BLUETOOTH' },
  getNetworkStateAsync: async () => ({ type: 'WIFI', isConnected: true, isInternetReachable: true }),
}), { virtual: true });

import AsyncStorage from '@react-native-async-storage/async-storage';
import { DatalyrSDK } from '../src/datalyr-sdk';
import { DatalyrSDKExpo } from '../src/datalyr-sdk-expo';
import { networkStatusManager } from '../src/network-status';

const circular = () => { const o: any = { name: 'press' }; o.self = o; return o; };

describe.each([
  ['bare React Native', () => new DatalyrSDK()],
  ['Expo', () => new DatalyrSDKExpo()],
] as Array<[string, () => any]>)('%s', (_name, create) => {
  let sent: any[];
  let sdk: any;
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

  beforeEach(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await (AsyncStorage as any).clear();
    sent = [];
    (global as any).fetch = async (_url: string, init: any) => {
      sent.push(JSON.parse(init.body));
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
    };
    sdk = create();
    await sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false, enableWebToAppAttribution: false });
  });
  afterEach(() => { sdk.destroy(); networkStatusManager.destroy(); jest.restoreAllMocks(); });
  const find = (event: string) => sent.find((e) => e.event === event);

  it('track(): the event is sent without the bad property', async () => {
    await sdk.track('purchase', { value: 5, currency: 'USD', source_event: circular(), big: BigInt(10) });
    await settle();
    expect(find('purchase').properties).toMatchObject({ value: 5, currency: 'USD' });
    expect(find('purchase').properties).not.toHaveProperty('source_event');
  });

  it('identify(): the user is identified and later events are still sent', async () => {
    await sdk.identify('user_1', { plan: 'pro', source_event: circular() });
    await sdk.track('purchase', { value: 5 });
    await settle();
    expect(find('$identify')).toMatchObject({ userId: 'user_1', properties: { plan: 'pro' } });
    expect(find('purchase')).toMatchObject({ userId: 'user_1', context: { userProperties: { plan: 'pro' } } });
  });

  it('identify(): properties too large for the server do not end up on every event', async () => {
    await sdk.identify('user_1', { avatar: 'x'.repeat(300_000) });
    await sdk.track('purchase', { value: 5 });
    await settle();
    expect(find('$identify').userId).toBe('user_1');
    expect(JSON.stringify(find('purchase')).length).toBeLessThan(10_000);
  });

  it('identify(): several calls together do not grow past what the server accepts', async () => {
    await sdk.identify('user_1', { a: 'x'.repeat(100_000) });
    await sdk.identify('user_1', { b: 'x'.repeat(100_000) });
    await sdk.track('purchase', { value: 5 });
    await settle();
    expect(sent.filter((e) => e.event === '$identify')).toHaveLength(2);
    for (const event of sent) expect(JSON.stringify(event).length).toBeLessThan(256_000);
  });

  it.each([
    ['a function', () => () => {}],
    ['a list', () => ['pro']],
    ['a property that throws', () => ({ get plan() { throw new Error('gone'); } })],
    ['an object without a prototype', () => ({ traits: Object.assign(Object.create(null), { plan: 'pro' }) })],
  ])('identify(): %s as properties still identifies the user', async (_what, properties) => {
    await sdk.identify('user_1', properties());
    await sdk.track('purchase', { value: 5 });
    await settle();
    expect([find('$identify')?.userId, find('purchase')?.userId]).toEqual(['user_1', 'user_1']);
  });

  it('track(): a property that throws does not cost the event', async () => {
    await sdk.track('purchase', { value: 5, get source() { throw new Error('gone'); } });
    await settle();
    expect(find('purchase').properties.value).toBe(5);
  });
});
