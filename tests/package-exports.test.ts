// What an app gets when it imports the package, resolved from package.json.
import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';

const root = path.join(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const PACKAGE = '/app/node_modules/@datalyr/react-native';
const files = new Map<string, string>([
  [`${PACKAGE}/package.json`, JSON.stringify(manifest)],
  [`${PACKAGE}/expo/package.json`, fs.existsSync(path.join(root, 'expo/package.json'))
    ? fs.readFileSync(path.join(root, 'expo/package.json'), 'utf8') : ''],
  ...['src/index.ts', 'src/expo.ts', 'lib/index.js', 'lib/index.d.ts', 'lib/expo.js', 'lib/expo.d.ts']
    .map((file): [string, string] => [`${PACKAGE}/${file}`, '']),
]);
const host: ts.ModuleResolutionHost = {
  fileExists: (file) => files.has(file),
  readFile: (file) => files.get(file),
  directoryExists: (dir) => [...files.keys()].some((file) => file.startsWith(`${dir}/`)),
};
// React Native's and Expo's own tsconfig: bundler resolution with this condition.
const BUNDLER = { moduleResolution: ts.ModuleResolutionKind.Bundler, customConditions: ['react-native'] };
const types = (specifier: string, options: ts.CompilerOptions = BUNDLER) =>
  ts.resolveModuleName(specifier, '/app/App.tsx', { module: ts.ModuleKind.ESNext, ...options }, host)
    .resolvedModule?.resolvedFileName;

it('gives TypeScript the type declarations, so an app does not type-check our source', () => {
  expect(types('@datalyr/react-native')).toBe(`${PACKAGE}/lib/index.d.ts`);
  expect(types('@datalyr/react-native/expo')).toBe(`${PACKAGE}/lib/expo.d.ts`);
});

it('still gives Metro the source', () => {
  expect(manifest.exports['.']['react-native']).toBe('./src/index.ts');
  expect(manifest.exports['./expo']['react-native']).toBe('./src/expo.ts');
});

it('older projects, which ignore "exports", find the Expo build too', () => {
  // TypeScript with Expo SDK 52, and Metro before React Native 0.79 / Expo SDK 53.
  expect(types('@datalyr/react-native/expo', { moduleResolution: ts.ModuleResolutionKind.Node10 })).toBe(`${PACKAGE}/lib/expo.d.ts`);
  const folder = JSON.parse(files.get(`${PACKAGE}/expo/package.json`) || '{}');
  expect(path.join('expo', folder['react-native'] ?? '')).toBe('src/expo.ts');
  expect(path.join('expo', folder.main ?? '')).toBe('lib/expo.js');
  expect(manifest.files).toContain('expo/');
});

it('lets tools read package.json and the config plugin', () => {
  for (const file of ['./package.json', './app.plugin.js']) {
    expect(manifest.exports[file]).toBe(file);
    expect(fs.existsSync(path.join(root, file))).toBe(true);
  }
});

it('the Expo build does not warn about a package it does not use', () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.isolateModules(() => {
    jest.doMock('react-native-device-info', () => { throw new Error('not installed'); });
    for (const name of ['expo-application', 'expo-device', 'expo-network']) jest.doMock(name, () => ({}), { virtual: true });
    require('../src/expo');
  });
  expect(warn.mock.calls.flat().join('\n')).not.toContain('react-native-device-info');
  warn.mockRestore();
});
