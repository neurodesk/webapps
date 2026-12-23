// Fails when a release in a computed catalog update no longer serves the archives it verified. The
// publish job runs it before each commit attempt. Uses no packages, so it runs beside the write token.
// With PARTIAL_OK=1 and BASE_CATALOG (plus optional BASE_SCANNER_PINS) set on a multi-entry update,
// entries that fail reverification are dropped with a warning and the surviving verified entries are
// re-applied cleanly to both registry/standalone.json and registry/scanner-releases.json.
// Usage: GH_TOKEN=... node scripts/verify-catalog-update.mjs update.json
import { readFile, writeFile } from 'node:fs/promises';
import { nativeReleases, portableSpecs } from './lib/native-releases.mjs';
import {
  buildSignedCatalogIndex,
  fetchSignedScannerCatalog,
  inspectArchiveScannerMarker,
  lookupSignedCatalogMarker,
} from './lib/scanner-verify.mjs';
import { applyCatalogUpdate, checkUpdateAssets, filterVerifiedUpdate } from './lib/standalone-import.mjs';

const [file] = process.argv.slice(2);
if (!file) throw new Error('Usage: verify-catalog-update.mjs update.json');
const repository = process.env.GITHUB_REPOSITORY || 'neurodesk/webapps';
const headers = { accept: 'application/vnd.github+json' };
if (process.env.GH_TOKEN) headers.authorization = `Bearer ${process.env.GH_TOKEN}`;

async function fetchRelease(tag) {
  const response = await fetch(`https://api.github.com/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`, { headers });
  if (!response.ok) throw new Error(`${tag}: HTTP ${response.status}`);
  return response.json();
}

async function fetchExternalRelease(externalRepo, tag) {
  const response = await fetch(`https://api.github.com/repos/${externalRepo}/releases/tags/${encodeURIComponent(tag)}`, { headers });
  if (!response.ok) throw new Error(`${externalRepo}@${tag}: HTTP ${response.status}`);
  return response.json();
}

const catalogPath = new URL('../registry/standalone.json', import.meta.url);
const pinsPath = new URL('../registry/scanner-releases.json', import.meta.url);
const pubKeyPath = new URL('../registry/scanner-catalog.pub.pem', import.meta.url);

const baseCatalogPath = process.env.BASE_CATALOG || catalogPath;
const basePinsPath = process.env.BASE_SCANNER_PINS || pinsPath;
const baseCatalog = JSON.parse(await readFile(baseCatalogPath, 'utf8'));
const basePins = JSON.parse(await readFile(basePinsPath, 'utf8'));
const update = JSON.parse(await readFile(file, 'utf8'));

const needsSignedCatalog = update.some((entry) => entry.scannerMarkers || entry.downloads?.some((d) => d.scanner !== undefined));
let signedCatalogIndex = null;
if (needsSignedCatalog) {
  try {
    const publicKeyPem = await readFile(pubKeyPath, 'utf8');
    const { signedCatalog, signatureRecord } = await fetchSignedScannerCatalog({ repository, headers });
    signedCatalogIndex = buildSignedCatalogIndex(signedCatalog, signatureRecord, publicKeyPem, { repository });
  } catch (error) {
    if (update.some((entry) => entry.scannerMarkers)) {
      console.log(`::warning::Signed scanner catalog could not be verified: ${error.message}`);
    }
  }
}

const natives = update.some((entry) => entry.downloads?.some((d) => d.scanner !== undefined))
  ? nativeReleases(await portableSpecs())
  : null;

async function verifyDownloadScanner({ id, version, download }) {
  const hit = lookupSignedCatalogMarker(signedCatalogIndex, {
    id,
    platform: download.platform,
    version,
    url: download.url,
    sha256: download.sha256,
    bytes: download.bytes,
  });
  if (hit) return hit;
  const source = (natives?.get(id) ?? []).find((src) => src.targets.includes(download.platform));
  const archiveLayout = source?.archiveLayout ?? (source?.portable === false ? 'flat' : 'single-top-dir');
  return inspectArchiveScannerMarker({
    id,
    version,
    platform: download.platform,
    url: download.url,
    sha256: download.sha256,
    archiveLayout,
    cacheFile: process.env.SCANNER_VERIFY_CACHE || null,
  });
}

const verifyOptions = {
  pins: basePins,
  catalog: baseCatalog,
  fetchExternalRelease,
  signedCatalogIndex,
  verifyDownloadScanner,
};

if (process.env.PARTIAL_OK === '1' && update.length > 1 && process.env.BASE_CATALOG) {
  const { verified, dropped } = await filterVerifiedUpdate(update, fetchRelease, {
    ...verifyOptions,
    onDrop: (entry, error) => console.log(`::warning::${entry.id}@${entry.version} dropped at commit verification: ${error.message}`),
  });
  if (dropped.length) {
    const nextCatalog = structuredClone(baseCatalog);
    const nextPins = structuredClone(basePins);
    applyCatalogUpdate(nextCatalog, verified, { pins: nextPins });
    await writeFile(catalogPath, `${JSON.stringify(nextCatalog, null, 2)}\n`);
    await writeFile(pinsPath, `${JSON.stringify(nextPins, null, 2)}\n`);
    await writeFile(file, `${JSON.stringify(verified, null, 2)}\n`);
  }
} else {
  await checkUpdateAssets(update, fetchRelease, verifyOptions);
}
console.log('every archive in the update is still the released one');
