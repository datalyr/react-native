// The device details of a bare React Native app, read from react-native-device-info.
import { clearDeviceInfoCache, getDeviceInfo } from '../src/utils';

const DeviceInfo = require('react-native-device-info');
const real = {
  getModel: () => 'Pixel 9', getManufacturer: async () => 'Google', getSystemVersion: () => '16',
  getVersion: () => '4.2.0', getBuildNumber: () => '420', getBundleId: () => 'com.example.shop',
  getCarrier: async () => 'Example Mobile', isEmulator: async () => true,
};

let before: any;
beforeEach(() => {
  before = { ...DeviceInfo };
  Object.assign(DeviceInfo, real);
  clearDeviceInfoCache();
});
afterEach(() => {
  Object.assign(DeviceInfo, before);
  clearDeviceInfoCache();
});

it("reports the app's version and the device's model, not placeholders", async () => {
  expect(await getDeviceInfo()).toMatchObject({
    model: 'Pixel 9', manufacturer: 'Google', osVersion: '16', appVersion: '4.2.0', buildNumber: '420',
    bundleId: 'com.example.shop', carrier: 'Example Mobile', isEmulator: true,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    locale: Intl.DateTimeFormat().resolvedOptions().locale,
  });
});

it('one detail that cannot be read does not cost the others', async () => {
  DeviceInfo.getManufacturer = async () => { throw new Error('no answer'); };
  expect(await getDeviceInfo()).toMatchObject({ model: 'Pixel 9', appVersion: '4.2.0', manufacturer: 'Apple' });
});

it('one detail that never comes does not hold back the others, or the events', async () => {
  jest.useFakeTimers();
  try {
    DeviceInfo.getCarrier = () => new Promise(() => {});
    const details = getDeviceInfo();
    await jest.advanceTimersByTimeAsync(6000);
    expect(await details).toMatchObject({ model: 'Pixel 9', appVersion: '4.2.0', carrier: undefined });
  } finally {
    jest.useRealTimers();
  }
}, 1000);
