#!/usr/bin/env node
// Extracts compact DICOM PS3.3/PS3.4/PS3.6 JSON lookup tables from a local
// dicom-validator standard cache (produced by dicom-validator 0.9.1 EditionReader).
// Usage: node scripts/extract-spec.mjs <standard-cache-dir> [edition]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const cacheDir = process.argv[2];
const edition = process.argv[3] || '2026e';

if (!cacheDir) {
  console.error('Usage: node scripts/extract-spec.mjs <standard-cache-dir> [edition]');
  process.exit(1);
}

const srcDir = resolve(cacheDir, edition, 'json');
const outDir = resolve(import.meta.dirname, '..', 'src', 'spec');
mkdirSync(outDir, { recursive: true });

for (const filename of ['dict_info.json', 'iod_info.json', 'module_info.json', 'uid_info.json']) {
  const data = JSON.parse(readFileSync(join(srcDir, filename), 'utf8'));
  writeFileSync(join(outDir, filename), `${JSON.stringify(data)}\n`);
}

const meta = {
  edition,
  generator: 'dicom-validator 0.9.1',
  source: `https://dicom.nema.org/medical/dicom/${edition}/`,
  parts: ['PS3.3', 'PS3.4', 'PS3.6'],
};
writeFileSync(join(outDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
console.log(`Extracted DICOM ${edition} specification tables to ${outDir}`);
