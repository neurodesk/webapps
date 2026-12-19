import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { canonicalUrl, fileHash } from '../../packages/desktop/src/bundle.js';

const root = resolve(import.meta.dirname, '../..');
const cache = process.env.NEURODESK_ASSET_CACHE || join(root, '.offline-cache');
const lockPath = join(root, 'registry/offline-assets.lock.json');
const refresh = process.argv.includes('--refresh');
const sources = JSON.parse(await readFile(join(root, 'registry/offline-assets.sources.json')));
const appOption = process.argv.indexOf('--app');
const selectedApp = appOption === -1 ? null : process.argv[appOption + 1];
if (appOption !== -1 && !Object.hasOwn(sources.apps, selectedApp)) {
  throw new Error('--app requires an app ID in offline-assets.sources.json');
}
const selected = selectedApp ? [[selectedApp, sources.apps[selectedApp]]] : Object.entries(sources.apps);
const KIND_PRIORITY = { model: 6, template: 5, example: 4, attribution: 3, 'runtime-cdn': 2, runtime: 1, dependency: 0 };
const sharedMeta = new Map();
for (const entries of Object.values(sources.apps)) {
  for (const entry of entries) {
    if (entry.path || !entry.url) continue;
    const url = canonicalUrl(entry.url);
    const meta = sharedMeta.get(url) || {};
    if (entry.license && !meta.license) meta.license = entry.license;
    if (entry.kind && (!meta.kind || (KIND_PRIORITY[entry.kind] ?? 0) > (KIND_PRIORITY[meta.kind] ?? 0))) {
      meta.kind = entry.kind;
    }
    sharedMeta.set(url, meta);
  }
}
let previous = { schemaVersion: 1, assets: {}, apps: {} };
try { previous = JSON.parse(await readFile(lockPath)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
const assets = refresh && !selectedApp ? {} : { ...previous.assets };
const apps = selectedApp ? { ...previous.apps } : {};
const tasks = new Map();
const failures = [];
await mkdir(cache, { recursive: true });

function checkSize(source, bytes) {
  if (source.bytes !== undefined && source.bytes !== bytes) {
    throw new Error(`Expected ${source.bytes} bytes, received ${bytes}`);
  }
}

async function acquire(source) {
  const url = canonicalUrl(source.url);
  // Assembled from this checkout, never fetched.
  if (source.path) return url;
  if (!refresh && source.sha256 && previous.assets[url]?.sha256 !== source.sha256) {
    throw new Error(`Locked checksum differs from the source pin: ${url}`);
  }
  // Share downloads and dependency discovery while checking each declaration.
  const existing = tasks.get(url);
  if (existing) {
    await existing;
    const { sha256, bytes } = assets[url];
    if (source.sha256 && source.sha256 !== sha256) {
      throw new Error(`Checksum mismatch, expected ${source.sha256}, received ${sha256}`);
    }
    checkSize(source, bytes);
    return url;
  }
  const task = (async () => {
    const expected = source.sha256 || previous.assets[url]?.sha256;
    if (!refresh && !expected) throw new Error(`Asset is not locked: ${url}`);
    let path = expected && join(cache, expected);
    let valid = false;
    if (path) {
      try { valid = await fileHash(path) === expected; } catch { valid = false; }
    }
    let contentType = previous.assets[url]?.contentType ?? null;
    if (!valid) {
      console.log(`Fetching ${url}`);
      let lastError;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const response = await fetch(url, {
            headers: { 'Accept-Encoding': 'identity' },
            signal: AbortSignal.timeout(300000),
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          contentType = response.headers.get('content-type');
          const temporary = join(cache, `${createHash('sha256').update(url).digest('hex')}.partial`);
          await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary));
          const sha256 = await fileHash(temporary);
          if (expected && expected !== sha256) throw new Error(`Checksum mismatch, expected ${expected}, received ${sha256}`);
          path = join(cache, sha256);
          await rename(temporary, path);
          lastError = null;
          break;
        } catch (error) { lastError = error; }
      }
      if (lastError) throw new Error(`${url}: ${lastError.message}`);
    }
    const sha256 = basename(path);
    const bytes = (await stat(path)).size;
    checkSize(source, bytes);
    const merged = sharedMeta.get(url);
    const kind = merged?.kind || source.kind || previous.assets[url]?.kind || 'dependency';
    const license = merged?.license || source.license || previous.assets[url]?.license;
    assets[url] = { sha256, bytes, contentType, kind, ...(license ? { license } : {}) };
    const children = [];
    if (bytes < 8_000_000 && (url.endsWith('.js') || url.endsWith('.mjs') || url.endsWith('/+esm'))) {
      const text = await readFile(path, 'utf8');
      // Static imports plus worker/dynamic-import relative module filenames and jsDelivr /+esm entries.
      for (const match of text.matchAll(/['"]((?:\.\.?\/|\/npm\/)[^'"\s]+(?:\.(?:m?js)|\/\+esm)(?:\?[^'"\s]*)?)['"]/g)) {
        children.push({ url: new URL(match[1], url).href, kind: 'runtime' });
      }
    }
    if (bytes < 8_000_000 && (url.endsWith('.css') || contentType?.startsWith('text/css'))) {
      const css = await readFile(path, 'utf8');
      for (const match of css.matchAll(/url\(['"]?([^'"\s)]+)['"]?\)/g)) {
        if (!match[1].startsWith('data:')) children.push({ url: new URL(match[1], url).href, kind: 'font' });
      }
    }
    if (url.includes('connectomes/') && url.endsWith('.json')) {
      const json = JSON.parse(await readFile(path, 'utf8'));
      for (const shard of json.shards || []) {
        if (!shard.sourceUrl) throw new Error(`Connectome shard has no sourceUrl: ${url}`);
        children.push({ url: shard.sourceUrl, sha256: shard.checksum?.replace('sha256:', ''), kind: 'connectome-shard' });
      }
    }
    const dependencies = [];
    for (const child of children) {
      if (canonicalUrl(child.url) === url) continue;
      await acquire(child);
      dependencies.push(canonicalUrl(child.url));
    }
    assets[url].dependencies = [...new Set(dependencies)].sort();
    return url;
  })();
  tasks.set(url, task);
  return task;
}

// Limit concurrent large model fetches while retaining completed downloads.
for (const [id, entries] of selected) {
  apps[id] = [];
  for (let offset = 0; offset < entries.length; offset += 4) {
    await Promise.all(entries.slice(offset, offset + 4).map(async source => {
      try { apps[id].push(await acquire(source)); }
      catch (error) { failures.push({ app: id, url: source.url, error: error.message }); }
    }));
  }
  apps[id].sort();
  const locked = [...(previous.apps[id] || [])].sort();
  if (!refresh && JSON.stringify(locked) !== JSON.stringify(apps[id])) {
    failures.push({ app: id, error: 'Locked asset list differs from sources; run with --refresh' });
  }
  console.log(`${id}: ${apps[id].length}/${entries.length} source assets`);
}
if (refresh && !failures.length) {
  // Drop lock records no app references anymore so targeted refreshes do not
  // leave orphaned assets that widen the CI app planner to the whole catalogue.
  const reachable = new Set(Object.values(apps).flat());
  for (const url of reachable) {
    for (const dependency of assets[url]?.dependencies ?? []) reachable.add(dependency);
  }
  for (const url of Object.keys(assets)) {
    if (!reachable.has(url)) delete assets[url];
  }
}
const lock = { schemaVersion: 1, assets: Object.fromEntries(Object.entries(assets).sort(([a], [b]) => a.localeCompare(b))), apps };
if (refresh && !failures.length) await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
await writeFile(join(cache, 'failures.json'), `${JSON.stringify(failures, null, 2)}\n`);
if (failures.length) {
  console.error(JSON.stringify(failures, null, 2));
  process.exitCode = 1;
} else console.log(selectedApp ? `Verified offline assets for ${selectedApp}.` : `Verified ${Object.keys(assets).length} offline assets.`);
