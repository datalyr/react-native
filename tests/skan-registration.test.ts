// SKAdNetwork registration sends the value 0, and must never lower a value sent before.
import { ConversionValueEncoder, ConversionTemplates } from '../src/ConversionValueEncoder';

let calls: string[];
let storage: any;
let bridge: any;
let register: () => Promise<any>;
let update: () => Promise<any>;

beforeEach(async () => {
  calls = [];
  register = async () => ({ framework: 'AdAttributionKit', registered: true });
  update = async () => ({ success: true });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.isolateModules(() => {
    const native = {
      registerForAttribution: () => { calls.push('register 0'); return register(); },
      updatePostbackConversionValue: (fine: number) => { calls.push(`update ${fine}`); return update(); },
      isSKAN4Available: async () => true,
    };
    jest.doMock('expo-modules-core', () => ({ requireNativeModule: () => native }));
    storage = require('@react-native-async-storage/async-storage');
    storage = storage.default ?? storage;
    bridge = require('../src/native/SKAdNetworkBridge').SKAdNetworkBridge;
  });
  await storage.clear();
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const value = (fineValue: number) => ({ fineValue, coarseValue: 'high', lockWindow: false, priority: 1 });

it('registers once on a new install', async () => {
  await bridge.registerForAttribution();
  await bridge.registerForAttribution();
  expect(calls).toEqual(['register 0']);
});

it('an app updated from a version without the marker keeps the value it already sent', async () => {
  await storage.setItem('@datalyr/skan_high_fine', '56');
  expect(await bridge.registerForAttribution()).toMatchObject({ registered: true });
  expect(calls).toEqual([]);
});

it('a conversion during registration is sent after it, not before', async () => {
  register = () => new Promise((resolve) => setTimeout(() => {
    calls.push('registered');
    resolve({ framework: 'AdAttributionKit', registered: true });
  }, 20));
  await Promise.all([bridge.registerForAttribution(), bridge.updatePostbackConversionValue(value(56))]);
  expect(calls).toEqual(['register 0', 'registered', 'update 56']);
});

it('a registration that never answers does not hold back conversions', async () => {
  jest.useFakeTimers();
  register = () => new Promise(() => {});
  void bridge.registerForAttribution();
  void bridge.updatePostbackConversionValue(value(56));
  await jest.advanceTimersByTimeAsync(11_000);
  expect(calls).toEqual(['register 0', 'update 56']);
});

it('a conversion counts as registration, also after a reset()', async () => {
  jest.useFakeTimers();
  register = () => new Promise(() => {});
  void bridge.registerForAttribution();
  void bridge.updatePostbackConversionValue(value(56));
  await jest.advanceTimersByTimeAsync(11_000);
  await bridge.resetConversionState();
  await bridge.registerForAttribution();
  expect(calls).toEqual(['register 0', 'update 56']);
});

it('an update that never answers does not hold back reset()', async () => {
  jest.useFakeTimers();
  update = () => new Promise(() => {});
  void bridge.updatePostbackConversionValue(value(56));
  let done = false;
  void bridge.resetConversionState().then(() => { done = true; });
  await jest.advanceTimersByTimeAsync(11_000);
  expect(done).toBe(true);
});

it.each([
  ['ecommerce', 'initiate_checkout', 32],
  ['ecommerce', 'complete_registration', 16],
  ['ecommerce', 'lead', 16],
  ['subscription', 'complete_registration', 16],
  ['subscription', 'lead', 16],
] as const)('%s: the event sent by our own helper, %s, has the value %i', (template, event, fine) => {
  expect(new ConversionValueEncoder(ConversionTemplates[template]).encode(event)).toBe(fine);
});
