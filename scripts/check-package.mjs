#!/usr/bin/env node
// Checks the package exactly as it is published.
//
//   npm run build && npm pack && node scripts/check-package.mjs datalyr-react-native-<version>.tgz
//
// - Every source file and only the files meant for apps are in it, and it stays small.
// - Every path that package.json and expo-module.config.json name exists.
// - The README's quick start compiles against it with each way TypeScript resolves packages.
// - Nothing public is gone compared with the version on npm: exports, their members, and
//   functions that now need more arguments. Skipped for a new major version.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

const MAX_UNPACKED_BYTES = 1_500_000;
const ALLOWED = /^(lib|src|ios|android)\/|^(expo\/package\.json|README\.md|CHANGELOG\.md|LICENSE|package\.json|app\.plugin\.js|expo-module\.config\.json|datalyr-react-native\.podspec)$/;
const FORBIDDEN = /^android\/build\/|(^|\/)(\.env[^/]*|\.npmrc|\.DS_Store|node_modules|__tests__)(\/|$)|\.(test|spec)\.|\.(tgz|log|map|jks|keystore|p8|p12|pem)$/;

const tarball = process.argv[2] && resolve(process.argv[2]);
if (!tarball || !existsSync(tarball)) {
  console.error('Usage: node scripts/check-package.mjs <package.tgz>');
  process.exit(1);
}
const work = mkdtempSync(join(tmpdir(), 'check-package-'));
process.on('exit', () => rmSync(work, { recursive: true, force: true }));
const problems = [];
const check = (ok, text) => { if (!ok) problems.push(text); };

const extract = (file, name) => {
  const dir = join(work, 'node_modules', '@datalyr', name);
  mkdirSync(dir, { recursive: true });
  execFileSync('tar', ['-xzf', file, '-C', dir, '--strip-components=1']);
  return dir;
};
const filesIn = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name));

const packed = extract(tarball, 'react-native');
const pkg = JSON.parse(readFileSync(join(packed, 'package.json'), 'utf8'));

// Files
const files = filesIn(packed);
const names = files.map((file) => relative(packed, file));
for (const name of names) check(ALLOWED.test(name) && !FORBIDDEN.test(name), `unexpected file: ${name}`);
const sources = execFileSync('git', ['ls-files', 'src', 'ios', 'android', 'expo'], { encoding: 'utf8' }).trim().split('\n');
for (const name of sources) check(names.includes(name), `missing file: ${name}`);
const size = files.reduce((sum, file) => sum + statSync(file).size, 0);
check(size <= MAX_UNPACKED_BYTES, `${size} bytes unpacked, more than ${MAX_UNPACKED_BYTES}`);
check(names.includes('LICENSE') && pkg.license === 'MIT', 'LICENSE is missing, or package.json does not say MIT');

// Paths
const paths = [];
const collect = (value) => {
  if (typeof value === 'string') paths.push(value);
  else if (value && typeof value === 'object') Object.values(value).forEach(collect);
};
collect([pkg.main, pkg.types, pkg.module, pkg['react-native'], pkg.exports]);
collect(JSON.parse(readFileSync(join(packed, 'expo-module.config.json'), 'utf8')).apple?.podspecPath);
for (const path of Object.values(JSON.parse(readFileSync(join(packed, 'expo/package.json'), 'utf8')))) paths.push(join('expo', path));
for (const path of paths) check(existsSync(join(packed, path)), `package.json or expo-module.config.json names a missing file: ${path}`);

// TypeScript, as an app sees it
const quickStart = readFileSync(join(packed, 'README.md'), 'utf8').match(/```typescript\n([\s\S]*?)```/)?.[1];
check(quickStart, 'README: no quick start found');
writeFileSync(join(work, 'package.json'), '{"type":"module"}');
writeFileSync(join(work, 'bare.ts'), quickStart ?? '');
writeFileSync(join(work, 'expo.ts'), (quickStart ?? '').replace("'@datalyr/react-native'", "'@datalyr/react-native/expo'"));
const { ModuleKind: M, ModuleResolutionKind: R } = ts;
const common = { strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022, types: [] };
const resolutions = [
  ['bundler', { module: M.ESNext, moduleResolution: R.Bundler }],
  ['bundler with the react-native condition', { module: M.ESNext, moduleResolution: R.Bundler, customConditions: ['react-native'] }],
  ['nodenext', { module: M.NodeNext, moduleResolution: R.NodeNext }],
  ['node, as in Expo SDK 52', { module: M.ESNext, moduleResolution: R.Node10 }],
];
for (const [name, options] of resolutions) {
  const program = ts.createProgram([join(work, 'bare.ts'), join(work, 'expo.ts')], { ...common, ...options });
  for (const d of ts.getPreEmitDiagnostics(program)) {
    problems.push(`TypeScript (${name}): ${relative(work, d.file?.fileName ?? '')} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
  }
  const source = program.getSourceFiles().find((file) => file.fileName.includes('@datalyr/react-native/src/'));
  check(!source, `TypeScript (${name}) reads our source, not the type declarations`);
}

// Public API against npm
const surface = (dir, entry) => {
  const program = ts.createProgram([join(dir, entry)], { ...common, module: M.ESNext, moduleResolution: R.Bundler });
  const checker = program.getTypeChecker();
  const file = program.getSourceFile(join(dir, entry));
  const found = new Map();
  const isPublic = (symbol) => !(symbol.declarations ?? []).some((d) => ts.getCombinedModifierFlags(d) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected));
  const needed = (type) => Math.max(-1, ...[...type.getCallSignatures(), ...type.getConstructSignatures()].map((s) => s.parameters.filter((p) => {
    const d = p.valueDeclaration;
    return d && ts.isParameter(d) && !d.questionToken && !d.initializer && !d.dotDotDotToken;
  }).length));
  const members = (prefix, type) => {
    for (const member of checker.getPropertiesOfType(type)) {
      const own = member.declarations?.some((d) => d.getSourceFile().fileName.startsWith(dir));
      if (own && isPublic(member) && member.name !== 'prototype') {
        found.set(`${prefix}.${member.name}`, needed(checker.getTypeOfSymbolAtLocation(member, file)));
      }
    }
  };
  for (const exported of checker.getExportsOfModule(checker.getSymbolAtLocation(file))) {
    const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
    const type = checker.getTypeOfSymbolAtLocation(symbol, file);
    found.set(exported.name, symbol.flags & ts.SymbolFlags.Value ? needed(type) : -1);
    if (symbol.flags & ts.SymbolFlags.Value) members(exported.name, type);
    if (symbol.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias)) members(`${exported.name}#`, checker.getDeclaredTypeOfSymbol(symbol));
  }
  return found;
};
const published = execFileSync('npm', ['pack', pkg.name, '--ignore-scripts', '--silent', '--pack-destination', work], { encoding: 'utf8' }).trim().split('\n').pop();
const before = extract(join(work, published), 'published');
const beforeVersion = JSON.parse(readFileSync(join(before, 'package.json'), 'utf8')).version;
if (beforeVersion.split('.')[0] === pkg.version.split('.')[0]) {
  for (const entry of ['lib/index.d.ts', 'lib/expo.d.ts']) {
    const [was, is] = [surface(before, entry), surface(packed, entry)];
    check(was.size > 50, `could not read the public API of ${beforeVersion}`);
    for (const [name, args] of was) {
      check(is.has(name), `${entry}: ${name} is public in ${beforeVersion} and gone here`);
      if (is.has(name) && args >= 0) check(is.get(name) <= args, `${entry}: ${name} needs ${is.get(name)} arguments, ${args} in ${beforeVersion}`);
    }
    console.log(`${entry}: ${is.size} public names, ${was.size} in ${beforeVersion}`);
  }
}

if (problems.length) {
  console.error(problems.map((problem) => `- ${problem}`).join('\n'));
  process.exit(1);
}
console.log(`${pkg.name} ${pkg.version}: ${names.length} files, ${Math.round(size / 1000)} kB unpacked. All checks passed.`);
