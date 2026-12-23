// Verify CLI scanner.json descriptors against the Ed25519-signed scanner-catalog release
// or directly from a verified release archive. Uses only Node built-ins so both compute
// and the dependency-free publish job can import it.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SCANNER_KEY_ID,
  extractScannerJsonFromArchive,
  verifyScannerCatalog,
} from '../scanner-catalog.mjs';
import {
  canonicalJsonBytes,
  descriptorSha256,
  validateScannerDescriptor,
} from './scanner-descriptor.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function buildSignedCatalogIndex(
  signedCatalog,
  signatureRecord,
  publicKeyPem,
  { repository = 'neurodesk/webapps', keyId = DEFAULT_SCANNER_KEY_ID } = {},
) {
  verifyScannerCatalog(signedCatalog, signatureRecord, publicKeyPem);
  if (signedCatalog.repository !== repository) {
    throw new Error(`Signed scanner catalog repository mismatch: expected ${repository}, got ${signedCatalog.repository}`);
  }
  if (signedCatalog.keyId !== keyId) {
    throw new Error(`Signed scanner catalog keyId mismatch: expected ${keyId}, got ${signedCatalog.keyId}`);
  }
  const index = new Map();
  for (const [appId, entry] of Object.entries(signedCatalog.apps ?? {})) {
    for (const archive of entry.archives ?? []) {
      const desc = archive.descriptor;
      if (desc.app !== appId || desc.version !== archive.version || desc.target !== archive.target) {
        throw new Error(`Signed scanner catalog identity mismatch for ${appId} (${archive.target})`);
      }
      const key = `${appId}\0${archive.target}\0${archive.version}`;
      index.set(key, {
        app: appId,
        target: archive.target,
        version: archive.version,
        url: archive.url,
        sha256: archive.sha256,
        bytes: archive.bytes,
        scanner: {
          displayName: desc.displayName,
          descriptorSha256: archive.descriptorSha256,
        },
      });
    }
  }
  return index;
}

export function lookupSignedCatalogMarker(index, { id, platform, version, url, sha256, bytes }) {
  if (!index) return null;
  const hit = index.get(`${id}\0${platform}\0${version}`);
  if (!hit) return null;
  if (hit.url !== url || hit.sha256 !== sha256 || hit.bytes !== bytes) return null;
  return { ...hit.scanner };
}

export async function fetchSignedScannerCatalog({
  repository = 'neurodesk/webapps',
  headers = {},
  fetcher = fetch,
} = {}) {
  const base = `https://github.com/${repository}/releases/download/scanner-catalog`;
  const [catalogRes, sigRes] = await Promise.all([
    fetcher(`${base}/scanner-catalog.json`, { headers, redirect: 'follow' }),
    fetcher(`${base}/scanner-catalog.json.sig`, { headers, redirect: 'follow' }),
  ]);
  if (!catalogRes.ok) throw new Error(`scanner-catalog.json: HTTP ${catalogRes.status}`);
  if (!sigRes.ok) throw new Error(`scanner-catalog.json.sig: HTTP ${sigRes.status}`);
  return {
    signedCatalog: await catalogRes.json(),
    signatureRecord: await sigRes.json(),
  };
}

function isRetryableDownloadError(error) {
  let current = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.httpStatus === 'number') {
      if (current.httpStatus === 408 || current.httpStatus === 429 || current.httpStatus >= 500) return true;
    }
    const text = `${current.code || ''} ${current.message || ''}`;
    if (/terminated|other side closed|aborted|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EPIPE|UND_ERR_|network|socket|premature close/i.test(text)) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

async function downloadAndVerifyArchive(url, expectedSha256, destPath, { fetcher = fetch, attempts = 3, backoffMs = 2000 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      let stream;
      if (url.startsWith('file://')) {
        stream = createReadStream(fileURLToPath(url));
      } else {
        const response = await fetcher(url, { redirect: 'follow' });
        if (!response.ok || !response.body) {
          const err = new Error(`Failed to download ${url}: HTTP ${response.status}`);
          err.httpStatus = response.status;
          throw err;
        }
        stream = Readable.fromWeb(response.body);
      }
      const hash = createHash('sha256');
      const out = createWriteStream(destPath);
      stream.on('data', (chunk) => hash.update(chunk));
      await pipeline(stream, out);
      const actualSha256 = hash.digest('hex');
      if (actualSha256 !== expectedSha256) {
        throw new Error(`SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actualSha256}`);
      }
      return;
    } catch (error) {
      lastError = error;
      if (attempt >= attempts || !isRetryableDownloadError(error)) throw error;
      if (backoffMs > 0) await sleep(backoffMs * 2 ** (attempt - 1));
    }
  }
  throw lastError;
}

function cacheKey({ id, version, platform, url, sha256 }) {
  return `${id}\0${version}\0${platform}\0${url}\0${sha256}`;
}

async function readVerifyCache(cacheFile) {
  if (!cacheFile) return {};
  try {
    const parsed = JSON.parse(await readFile(cacheFile, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function writeVerifyCache(cacheFile, data) {
  if (!cacheFile) return;
  await writeFile(cacheFile, `${JSON.stringify(data, null, 2)}\n`);
}

export async function inspectArchiveScannerMarker({
  id,
  version,
  platform,
  url,
  sha256,
  archiveLayout = 'single-top-dir',
  fetcher = fetch,
  attempts = 3,
  backoffMs = 2000,
  cacheFile = null,
}) {
  const key = cacheKey({ id, version, platform, url, sha256 });
  if (cacheFile) {
    const cache = await readVerifyCache(cacheFile);
    if (Object.hasOwn(cache, key)) return cache[key];
  }
  const ext = url.endsWith('.zip') ? '.zip' : '.tar.gz';
  const scratch = await mkdtemp(join(tmpdir(), 'standalone-scanner-verify-'));
  try {
    const archivePath = join(scratch, `${id}-${platform}${ext}`);
    await downloadAndVerifyArchive(url, sha256, archivePath, { fetcher, attempts, backoffMs });
    const rawBytes = await extractScannerJsonFromArchive(archivePath, archiveLayout);
    let result = null;
    if (rawBytes) {
      const parsed = JSON.parse(rawBytes.toString('utf8'));
      validateScannerDescriptor(parsed);
      const canonical = canonicalJsonBytes(parsed);
      if (!rawBytes.equals(canonical)) {
        throw new Error(`${id}@${version} (${platform}): embedded scanner.json is not canonical UTF-8 LF JSON`);
      }
      if (parsed.app !== id || parsed.version !== version || parsed.target !== platform) {
        throw new Error(`${id}@${version} (${platform}): embedded scanner.json identity mismatch (${parsed.app}@${parsed.version} ${parsed.target})`);
      }
      result = {
        displayName: parsed.displayName,
        descriptorSha256: descriptorSha256(parsed),
      };
    }
    if (cacheFile) {
      const cache = await readVerifyCache(cacheFile);
      cache[key] = result;
      await writeVerifyCache(cacheFile, cache);
    }
    return result;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
