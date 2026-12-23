// react-native-device-info mock. Only functions the real package has (12.x to 15.x): a
// function that exists here but not there hides a failure in every real app.
module.exports = {
  getModel: () => 'iPhone15', getManufacturer: async () => 'Apple', getManufacturerSync: () => 'Apple',
  getSystemVersion: () => '17.0', getVersion: () => '1.0.0',
  getBuildNumber: () => '1', getBundleId: () => 'com.test.app',
  getCarrier: async () => '', isEmulator: async () => false,
  getDeviceId: () => 'iPhone15,2',
};
