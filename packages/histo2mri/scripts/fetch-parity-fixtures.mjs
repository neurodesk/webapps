// Downloads the histo2mri v0.2.0 container parity fixtures (the D1 set) that test/parity.test.js
// gates the engine against, from the public example dataset at the commit pinned in
// parity-manifest.json, and verifies every file's size and SHA-256.
//
//   fetch-parity-fixtures.mjs --dir <path> [--sections NBEX919_P2306,NBP5716_P3109]
//
// Layout written under <path> (what HISTO2MRI_PARITY_FIXTURES_DIR expects):
//   manifest.json                   the dataset's fixture manifest (pinned by size and SHA-256)
//   fixtures/<section>/cpu12/...    container stage outputs
//   cleanslide/sub-*/micr/...       cleaned histology, tissue mask and sidecar
//   bids_view/...                   raw NextBrain T1w, brain mask and section sidecar
//
// The fixture manifest is verified against the pin before its file list is trusted. Files
// already present with the pinned size and SHA-256 are kept; anything else is downloaded again.
// Transient HTTP failures (network errors, 408, 429, 5xx) are retried; a size or SHA-256
// mismatch, or any other HTTP status, fails at once. Exit status: 0 every file verified,
// 1 a download or verification failed, 2 usage error.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const PIN = JSON.parse(await readFile(fileURLToPath(new URL('./parity-manifest.json', import.meta.url)), 'utf8'));
const ATTEMPTS = 5;
const ATTEMPT_TIMEOUT_MS = 10 * 60 * 1000;
const CONCURRENCY = 4;

function usage(message) {
  if (message) console.error(`fetch-parity-fixtures: ${message}`);
  console.error('usage: fetch-parity-fixtures.mjs --dir <path> [--sections <section>[,<section>...]]');
  process.exit(2);
}

function parseArgs(argv) {
  const out = { dir: null, sections: null };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if ((flag === '--dir' || flag === '--sections') && (value === undefined || value.startsWith('--'))) usage(`${flag} needs a value`);
    if (flag === '--dir') out.dir = resolve(value);
    else if (flag === '--sections') out.sections = value.split(',').map((s) => s.trim()).filter(Boolean);
    else usage(`unknown argument ${flag}`);
    i++;
  }
  if (!out.dir) usage('--dir is required');
  return out;
}

if (!/^[0-9a-f]{40}$/.test(PIN.revision)) throw new Error(`parity-manifest.json revision ${PIN.revision} is not a commit`);
const BASE_URL = `https://huggingface.co/datasets/${PIN.datasetRepo}/resolve/${PIN.revision}/`;

/** A dataset-relative path that stays inside the destination once joined. */
function safeRelative(rel) {
  const n = normalize(rel);
  if (isAbsolute(n) || n === '..' || n.startsWith(`..${sep}`) || n.includes(`${sep}..${sep}`)) {
    throw new Error(`refusing unsafe path ${rel}`);
  }
  return n;
}

async function sha256OfFile(path) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), async function* (source) {
    for await (const chunk of source) hash.update(chunk);
  });
  return hash.digest('hex');
}

async function isVerified(path, bytes, sha256) {
  try {
    if ((await stat(path)).size !== bytes) return false;
  } catch {
    return false;
  }
  return (await sha256OfFile(path)) === sha256;
}

class TransientError extends Error {}

function isTransientStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

async function downloadOnce(url, dest, bytes, sha256) {
  const part = `${dest}.part`;
  let response;
  try {
    response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS) });
  } catch (error) {
    throw new TransientError(`request failed: ${error.cause?.message ?? error.message}`);
  }
  if (!response.ok) {
    await response.body?.cancel();
    const message = `HTTP ${response.status} ${response.statusText}`;
    throw isTransientStatus(response.status) ? new TransientError(message) : new Error(message);
  }
  const hash = createHash('sha256');
  let size = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > bytes) {
        callback(new Error(`more than the pinned ${bytes} bytes`));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(part));
  } catch (error) {
    await rm(part, { force: true });
    if (size > bytes) throw error;
    throw new TransientError(`transfer interrupted after ${size} bytes: ${error.cause?.message ?? error.message}`);
  }
  const digest = hash.digest('hex');
  if (size !== bytes || digest !== sha256) {
    await rm(part, { force: true });
    throw new Error(`got ${size} bytes with SHA-256 ${digest}, pinned ${bytes} bytes with SHA-256 ${sha256}`);
  }
  await rename(part, dest);
}

/** Ensure `dest` holds the pinned bytes of dataset path `rel`; returns 'cached' or 'fetched'. */
async function ensure(rel, dest, bytes, sha256) {
  if (await isVerified(dest, bytes, sha256)) return 'cached';
  await mkdir(dirname(dest), { recursive: true });
  const url = BASE_URL + rel.split('/').map(encodeURIComponent).join('/');
  for (let attempt = 1; ; attempt++) {
    try {
      await downloadOnce(url, dest, bytes, sha256);
      return 'fetched';
    } catch (error) {
      if (!(error instanceof TransientError) || attempt === ATTEMPTS) {
        throw new Error(`${rel}: ${error.message}${error instanceof TransientError ? ` (after ${attempt} attempts)` : ''}`);
      }
      const wait = 5 * attempt;
      console.error(`  ${rel}: ${error.message}; retrying in ${wait} s (attempt ${attempt + 1}/${ATTEMPTS})`);
      await sleep(wait * 1000);
    }
  }
}

async function runPool(items, worker) {
  let next = 0;
  const failures = [];
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      try {
        await worker(item);
      } catch (error) {
        failures.push(error.message);
      }
    }
  }));
  return failures;
}

const { dir, sections: wanted } = parseArgs(process.argv.slice(2));
const started = performance.now();

// 1. The fixture manifest, verified against the pin before anything in it is used.
const manifestPath = join(dir, 'manifest.json');
const counts = { cached: 0, fetched: 0 };
await mkdir(dir, { recursive: true });
try {
  counts[await ensure(PIN.manifest.path, manifestPath, PIN.manifest.bytes, PIN.manifest.sha256)]++;
} catch (error) {
  console.error(`fetch-parity-fixtures: ${error.message}`);
  process.exit(1);
}
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
for (const key of ['histo2mriVersion', 'cleanslideVersion', 'containerImage']) {
  if (manifest[key] !== PIN[key]) {
    console.error(`fetch-parity-fixtures: the fixture manifest's ${key} is ${manifest[key]}, parity-manifest.json pins ${PIN[key]}`);
    process.exit(1);
  }
}

// 2. The files the requested sections need.
const sections = wanted ?? manifest.sections;
for (const s of sections) {
  if (!manifest.sections.includes(s)) usage(`unknown section ${s} (the fixtures hold ${manifest.sections.join(', ')})`);
}
const subjects = new Set(sections.map((s) => `sub-${s.split('_')[0]}`));
const files = [];
for (const [rel, { bytes, sha256 }] of Object.entries(manifest.files)) {
  const [kind, owner] = rel.split('/');
  if ((kind === 'fixtures' && sections.includes(owner)) || (kind === 'cleanslide' && subjects.has(owner))) {
    files.push({ rel: `${PIN.prefix}/${rel}`, dest: join(dir, safeRelative(rel)), bytes, sha256 });
  }
}
for (const { path, bytes, sha256 } of PIN.rawInputs) {
  if (path.split('/').some((part) => subjects.has(part))) {
    files.push({ rel: path, dest: join(dir, 'bids_view', safeRelative(path)), bytes, sha256 });
  }
}
for (const s of sections) {
  if (!files.some((f) => f.rel.startsWith(`${PIN.prefix}/fixtures/${s}/`))) {
    console.error(`fetch-parity-fixtures: the fixture manifest lists no fixtures for ${s}`);
    process.exit(1);
  }
}

// 3. Download and verify.
let fetchedBytes = 0;
const failures = await runPool(files.sort((a, b) => b.bytes - a.bytes), async (f) => {
  const outcome = await ensure(f.rel, f.dest, f.bytes, f.sha256);
  counts[outcome]++;
  if (outcome === 'fetched') {
    fetchedBytes += f.bytes;
    console.log(`  fetched ${f.rel} (${(f.bytes / 1e6).toFixed(1)} MB)`);
  }
});
if (failures.length) {
  for (const message of failures.sort()) console.error(`fetch-parity-fixtures: ${message}`);
  process.exit(1);
}
const seconds = ((performance.now() - started) / 1000).toFixed(1);
console.log(
  `histo2mri parity fixtures: ${files.length + 1} files verified for ${sections.join(', ')} ` +
  `(${counts.fetched} fetched, ${(fetchedBytes / 1e6).toFixed(1)} MB; ${counts.cached} cached) ` +
  `from ${PIN.datasetRepo}@${PIN.revision.slice(0, 12)} in ${seconds} s`,
);
