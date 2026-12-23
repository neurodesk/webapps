// Write a computed catalog update into registry/standalone.json (and registry/scanner-releases.json
// when scanner platforms change), then deterministically project scanner rows. Uses no packages, so
// the job that holds a write token never runs dependency code.
// Usage: node scripts/apply-catalog-update.mjs update.json
import { readFile, writeFile } from 'node:fs/promises';
import { applyCatalogUpdate } from './lib/standalone-import.mjs';

const [file] = process.argv.slice(2);
if (!file) throw new Error('Usage: apply-catalog-update.mjs update.json');
const catalogPath = new URL('../registry/standalone.json', import.meta.url);
const pinsPath = new URL('../registry/scanner-releases.json', import.meta.url);
const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
const pinsRaw = await readFile(pinsPath, 'utf8');
const pins = JSON.parse(pinsRaw);
const update = JSON.parse(await readFile(file, 'utf8'));
applyCatalogUpdate(catalog, update, { pins });
await writeFile(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);
const nextPinsRaw = `${JSON.stringify(pins, null, 2)}\n`;
if (nextPinsRaw !== pinsRaw) {
  await writeFile(pinsPath, nextPinsRaw);
}
