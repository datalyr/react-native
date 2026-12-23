#!/usr/bin/env node
// Prints one version's part of CHANGELOG.md; fails when it has none.
// Usage: node scripts/release-notes.mjs 1.11.0
import { readFileSync } from 'node:fs';

const version = process.argv[2];
const parts = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8').split(/^(?=## \[)/m);
const notes = parts.find((part) => part.startsWith(`## [${version}]`))?.split('\n').slice(1).join('\n').trim();
if (!notes) {
  console.error(`CHANGELOG.md has no text for ${version}`);
  process.exit(1);
}
console.log(notes);
