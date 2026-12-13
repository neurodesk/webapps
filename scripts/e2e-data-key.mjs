#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appInputs, assetClosure, OFFLINE_LOCK } from './lib/offline-inputs.mjs';

// Cache identity only. Provisioners still verify the bytes after every restore.
export function dataKey(root, app, lock) {
  const hash = createHash('sha256');
  const { documents, tokens } = appInputs(root, app);
  hash.update(JSON.stringify(documents));
  const urls = new Set(lock.apps[app] ?? []);
  for (const [url, pin] of Object.entries(lock.assets)) {
    if (tokens.has(url) || tokens.has(pin.sha256)) urls.add(url);
  }
  for (const url of [...assetClosure(urls, lock.assets)].sort()) {
    hash.update(JSON.stringify([url, lock.assets[url]]));
  }
  return hash.digest('hex');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  const raw = readFileSync(join(root, OFFLINE_LOCK));
  try {
    const lock = JSON.parse(raw);
    if (lock.schemaVersion !== 1) throw new Error('Unknown lock schema');
    console.log(`pins=${dataKey(root, process.argv[2], lock)}`);
  } catch (error) {
    console.error(`Using the full offline lock for this cache key (${error.message})`);
    console.log(`pins=${createHash('sha256').update(raw).digest('hex')}`);
  }
}
