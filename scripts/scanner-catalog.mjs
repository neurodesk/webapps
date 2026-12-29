#!/usr/bin/env node
// Build, sign (Ed25519) and verify the external scanner-catalog.json that binds
// neurodesk/webapps CLI archive digests to their resolved scanner.json descriptors.
// Uses only Node built-ins (node:crypto Ed25519, node:zlib) so release jobs need no extra packages.
//
// Usage:
//   node scripts/scanner-catalog.mjs generate --out scanner-catalog.json [--key-id neurodesk-scanner-2026] [--verify-archives] [--strict] [--generated-at <ISO>]
//   node scripts/scanner-catalog.mjs keygen --private-out key.pem --public-out pub.pem
//   node scripts/scanner-catalog.mjs sign --catalog scanner-catalog.json (--key key.pem | --key-env ENV) --out scanner-catalog.json.sig [--key-id neurodesk-scanner-2026]
//   node scripts/scanner-catalog.mjs verify --catalog scanner-catalog.json --sig scanner-catalog.json.sig --pub pub.pem
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, realpathSync } from 'node:fs';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createGunzip, inflateRawSync } from 'node:zlib';
import { nativeReleases, portableSpecs } from './lib/native-releases.mjs';
import {
  buildScannerDescriptor,
  canonicalJsonBytes,
  descriptorSha256,
  resolveScannerOperation,
  validateScannerDescriptor,
} from './lib/scanner-descriptor.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
export const SCANNER_CATALOG_SCHEMA_VERSION = 1;
export const DEFAULT_SCANNER_KEY_ID = 'neurodesk-scanner-2026';
const MAX_DESCRIPTOR_BYTES = 1024 * 1024;

function isExpectedScannerEntry(rawName, archiveLayout) {
  const cleaned = rawName.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned || cleaned.includes('..') || cleaned.startsWith('/')) return false;
  const parts = cleaned.split('/').filter(Boolean);
  if (archiveLayout === 'flat') return parts.length === 1 && parts[0] === 'scanner.json';
  return (parts.length === 2 && parts[1] === 'scanner.json') || (parts.length === 1 && parts[0] === 'scanner.json');
}

/**
 * Extract raw `scanner.json` bytes from a `.zip` archive by reading only its
 * central directory and the matching entry's local payload.
 */
async function extractScannerJsonFromZip(archivePath, archiveLayout) {
  const fh = await open(archivePath, 'r');
  try {
    const { size } = await fh.stat();
    if (size < 22) throw new Error(`ZIP archive too small: ${archivePath}`);
    const tailLen = Math.min(size, 65557);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);

    let eocdOffset = -1;
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset < 0) throw new Error(`Invalid ZIP archive (missing EOCD): ${archivePath}`);

    let cdSize = tail.readUInt32LE(eocdOffset + 12);
    let cdOffset = tail.readUInt32LE(eocdOffset + 16);
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff) {
      // ZIP64 EOCD locator sits 20 bytes before EOCD.
      const locOffset = eocdOffset - 20;
      if (locOffset < 0 || tail.readUInt32LE(locOffset) !== 0x07064b50) {
        throw new Error(`Invalid ZIP64 locator in ${archivePath}`);
      }
      const z64Offset = Number(tail.readBigUInt64LE(locOffset + 8));
      const z64 = Buffer.alloc(56);
      await fh.read(z64, 0, 56, z64Offset);
      if (z64.readUInt32LE(0) !== 0x06064b50) throw new Error(`Invalid ZIP64 EOCD in ${archivePath}`);
      cdSize = Number(z64.readBigUInt64LE(40));
      cdOffset = Number(z64.readBigUInt64LE(48));
    }

    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);

    let pos = 0;
    while (pos + 46 <= cd.length) {
      if (cd.readUInt32LE(pos) !== 0x02014b50) break;
      const method = cd.readUInt16LE(pos + 10);
      let compSize = cd.readUInt32LE(pos + 20);
      let uncompSize = cd.readUInt32LE(pos + 24);
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      let localHeaderOffset = cd.readUInt32LE(pos + 42);
      const name = cd.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');

      if (compSize === 0xffffffff || uncompSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
        let ep = pos + 46 + nameLen;
        const extraEnd = ep + extraLen;
        while (ep + 4 <= extraEnd) {
          const headerId = cd.readUInt16LE(ep);
          const dataSize = cd.readUInt16LE(ep + 2);
          ep += 4;
          if (headerId === 0x0001) {
            let zp = ep;
            if (uncompSize === 0xffffffff) { uncompSize = Number(cd.readBigUInt64LE(zp)); zp += 8; }
            if (compSize === 0xffffffff) { compSize = Number(cd.readBigUInt64LE(zp)); zp += 8; }
            if (localHeaderOffset === 0xffffffff) { localHeaderOffset = Number(cd.readBigUInt64LE(zp)); }
            break;
          }
          ep += dataSize;
        }
      }

      pos += 46 + nameLen + extraLen + commentLen;
      if (!isExpectedScannerEntry(name, archiveLayout)) continue;
      if (uncompSize > MAX_DESCRIPTOR_BYTES) {
        throw new Error(`scanner.json exceeds ${MAX_DESCRIPTOR_BYTES} bytes in ${archivePath}`);
      }
      const lfh = Buffer.alloc(30);
      await fh.read(lfh, 0, 30, localHeaderOffset);
      if (lfh.readUInt32LE(0) !== 0x04034b50) throw new Error(`Invalid ZIP local header in ${archivePath}`);
      const lfhNameLen = lfh.readUInt16LE(26);
      const lfhExtraLen = lfh.readUInt16LE(28);
      const dataOffset = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
      const compressed = Buffer.alloc(compSize);
      await fh.read(compressed, 0, compSize, dataOffset);
      if (method === 0) return compressed;
      if (method === 8) return inflateRawSync(compressed, { maxOutputLength: MAX_DESCRIPTOR_BYTES });
      throw new Error(`Unsupported ZIP compression method ${method} for ${name} in ${archivePath}`);
    }
    return null;
  } finally {
    await fh.close();
  }
}

/**
 * Extract raw `scanner.json` bytes from a `.tar.gz` archive by streaming through
 * gzip and tar 512-byte headers without buffering the full archive in memory.
 */
async function extractScannerJsonFromTarGz(archivePath, archiveLayout) {
  return new Promise((resolvePromise, rejectPromise) => {
    const gunzip = createGunzip();
    const input = createReadStream(archivePath);
    let settled = false;
    let buf = Buffer.alloc(0);
    let state = 'header';
    let remaining = 0;
    let padding = 0;
    let captureKind = null;
    let captured = [];
    let nextLongName = null;

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      input.destroy();
      gunzip.destroy();
      if (err) rejectPromise(err);
      else resolvePromise(result);
    };

    const parseOctal = (slice) => {
      const s = slice.toString('ascii').replace(/\0.*$/, '').trim();
      return s ? Number.parseInt(s, 8) : 0;
    };

    const parsePaxPath = (raw) => {
      let idx = 0;
      const text = raw.toString('utf8');
      while (idx < text.length) {
        const space = text.indexOf(' ', idx);
        if (space < 0) break;
        const len = Number.parseInt(text.slice(idx, space), 10);
        if (!Number.isFinite(len) || len <= 0) break;
        const record = text.slice(space + 1, idx + len);
        if (record.startsWith('path=')) return record.slice(5).replace(/\n$/, '');
        idx += len;
      }
      return null;
    };

    gunzip.on('data', (chunk) => {
      if (settled) return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (!settled) {
        if (state === 'header') {
          if (buf.length < 512) break;
          const header = buf.subarray(0, 512);
          buf = buf.subarray(512);
          if (header.every((b) => b === 0)) {
            finish(null, null);
            return;
          }
          const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
          const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
          const typeFlag = String.fromCharCode(header[156]);
          const size = parseOctal(header.subarray(124, 136));
          const fullName = nextLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
          nextLongName = null;
          remaining = size;
          padding = (512 - (size % 512)) % 512;
          captured = [];
          if (typeFlag === 'L') {
            captureKind = 'longname';
          } else if (typeFlag === 'x') {
            captureKind = 'pax';
          } else if ((typeFlag === '0' || typeFlag === '\0') && isExpectedScannerEntry(fullName, archiveLayout)) {
            if (size > MAX_DESCRIPTOR_BYTES) {
              finish(new Error(`scanner.json exceeds ${MAX_DESCRIPTOR_BYTES} bytes in ${archivePath}`));
              return;
            }
            captureKind = 'scanner';
          } else {
            captureKind = null;
          }
          if (remaining === 0) {
            if (captureKind === 'scanner') {
              finish(null, Buffer.alloc(0));
              return;
            }
            captureKind = null;
            continue;
          }
          state = 'data';
        } else if (state === 'data') {
          const take = Math.min(remaining, buf.length);
          if (take > 0) {
            if (captureKind) captured.push(Buffer.from(buf.subarray(0, take)));
            buf = buf.subarray(take);
            remaining -= take;
          }
          if (remaining > 0) break;
          if (captureKind === 'scanner') {
            finish(null, Buffer.concat(captured));
            return;
          }
          if (captureKind === 'longname') {
            nextLongName = Buffer.concat(captured).toString('utf8').replace(/\0.*$/, '');
          } else if (captureKind === 'pax') {
            nextLongName = parsePaxPath(Buffer.concat(captured));
          }
          captureKind = null;
          state = padding > 0 ? 'pad' : 'header';
        } else if (state === 'pad') {
          if (buf.length < padding) break;
          buf = buf.subarray(padding);
          padding = 0;
          state = 'header';
        }
      }
    });

    input.on('error', (err) => finish(err));
    gunzip.on('error', (err) => finish(err));
    gunzip.on('end', () => finish(null, null));
    input.pipe(gunzip);
  });
}

export async function extractScannerJsonFromArchive(archivePath, archiveLayout = 'single-top-dir') {
  if (archivePath.endsWith('.zip')) return extractScannerJsonFromZip(archivePath, archiveLayout);
  if (archivePath.endsWith('.tar.gz') || archivePath.endsWith('.tgz')) {
    return extractScannerJsonFromTarGz(archivePath, archiveLayout);
  }
  throw new Error(`Unsupported archive extension for ${archivePath}`);
}

async function fetchArchiveAndVerifySha256(url, expectedSha256, destPath) {
  let stream;
  if (url.startsWith('file://')) {
    stream = createReadStream(fileURLToPath(url));
  } else {
    const response = await fetch(url, { redirect: 'follow' });
    if (!response.ok || !response.body) {
      throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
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
  return destPath;
}

export async function buildScannerCatalog({
  root = repoRoot,
  standalone,
  keyId = DEFAULT_SCANNER_KEY_ID,
  verifyArchives = false,
  strict = false,
  generatedAt,
  logger = console,
} = {}) {
  const catalog = standalone ?? JSON.parse(await readFile(join(root, 'registry/standalone.json'), 'utf8'));
  const specs = await portableSpecs(root);
  const natives = nativeReleases(specs);
  const apps = {};
  const skipped = [];
  const scratch = verifyArchives ? await mkdtemp(join(tmpdir(), 'scanner-catalog-verify-')) : null;

  try {
    for (const [appId, entry] of Object.entries(catalog.apps ?? {})) {
      let contract;
      try {
        contract = JSON.parse(await readFile(join(root, 'apps', appId, 'automation.json'), 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      const resolvedOp = resolveScannerOperation(contract);
      if (!resolvedOp) continue;
      const { op } = resolvedOp;

      const sources = natives.get(appId) ?? [];
      const archives = [];
      for (const download of entry.downloads ?? []) {
        if (download.kind !== 'cli') continue;
        if (!['linux-x64', 'windows-x64'].includes(download.platform)) continue;
        const source = sources.find((src) => src.targets.includes(download.platform));
        const specTarget = source?.spec?.targets?.[download.platform];
        const executable = specTarget?.executable ?? (download.platform === 'windows-x64' ? `${appId}.exe` : appId);
        const archiveLayout = source?.archiveLayout ?? (source?.portable === false ? 'flat' : 'single-top-dir');
        const notices = source?.notices ?? (source?.portable === false
          ? ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']
          : ['LICENSE', 'NOTICE']);

        let descriptor;
        if (verifyArchives) {
          const ext = download.url.endsWith('.zip') ? '.zip' : '.tar.gz';
          const archiveFile = join(scratch, `${appId}-${download.platform}${ext}`);
          await fetchArchiveAndVerifySha256(download.url, download.sha256, archiveFile);
          const rawBytes = await extractScannerJsonFromArchive(archiveFile, archiveLayout);
          await rm(archiveFile, { force: true });
          if (!rawBytes) {
            const label = `${appId}@${download.version} (${download.platform})`;
            skipped.push(label);
            logger.warn?.(`Skipping ${label}: archive does not contain embedded scanner.json`);
            continue;
          }
          const parsed = JSON.parse(rawBytes.toString('utf8'));
          validateScannerDescriptor(parsed);
          const canonical = canonicalJsonBytes(parsed);
          if (!rawBytes.equals(canonical)) {
            throw new Error(
              `${appId}@${download.version} (${download.platform}): embedded scanner.json is not canonical UTF-8 LF JSON`,
            );
          }
          if (parsed.app !== appId || parsed.version !== download.version || parsed.target !== download.platform) {
            throw new Error(
              `${appId}@${download.version} (${download.platform}): embedded scanner.json identity mismatch (${parsed.app}@${parsed.version} ${parsed.target})`,
            );
          }
          descriptor = parsed;
        } else {
          descriptor = buildScannerDescriptor({
            contract,
            version: download.version,
            target: download.platform,
            executable,
            archiveLayout,
            notices,
          });
        }

        archives.push({
          target: download.platform,
          version: download.version,
          url: download.url,
          sha256: download.sha256,
          bytes: download.bytes,
          ...(download.validationUrl ? { validationUrl: download.validationUrl } : {}),
          ...(download.modelsIncluded !== undefined ? { modelsIncluded: download.modelsIncluded } : {}),
          descriptorSha256: descriptorSha256(descriptor),
          descriptor,
        });
      }
      if (archives.length) {
        apps[appId] = {
          app: appId,
          displayName: op.scanner.displayName,
          description: op.scanner.description,
          archives: archives.sort((a, b) => a.target.localeCompare(b.target)),
        };
      }
    }
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }

  if (verifyArchives && strict && skipped.length > 0) {
    throw new Error(`Strict archive verification failed; missing scanner.json in: ${skipped.join(', ')}`);
  }

  return {
    schemaVersion: SCANNER_CATALOG_SCHEMA_VERSION,
    repository: catalog.repository ?? 'neurodesk/webapps',
    keyId,
    ...(generatedAt ? { generatedAt } : {}),
    apps: Object.fromEntries(Object.keys(apps).sort().map((id) => [id, apps[id]])),
  };
}

export function generateEd25519Keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    publicKeyHex: rawPub.toString('hex'),
  };
}

export function signScannerCatalog(catalog, privateKeyPem, { keyId = catalog.keyId ?? DEFAULT_SCANNER_KEY_ID } = {}) {
  const payload = canonicalJsonBytes(catalog);
  const key = createPrivateKey(privateKeyPem);
  const signature = sign(null, payload, key).toString('base64');
  return {
    schemaVersion: 1,
    algorithm: 'ed25519',
    keyId,
    signature,
  };
}

export function verifyScannerCatalog(catalog, signatureRecord, publicKeyPem) {
  if (!catalog || catalog.schemaVersion !== 1 || typeof catalog.keyId !== 'string' || !catalog.keyId) {
    throw new Error('Invalid scanner catalog envelope');
  }
  if (!signatureRecord || signatureRecord.schemaVersion !== 1 || signatureRecord.algorithm !== 'ed25519' || typeof signatureRecord.signature !== 'string' || typeof signatureRecord.keyId !== 'string' || !signatureRecord.keyId) {
    throw new Error('Invalid scanner catalog signature envelope');
  }
  if (signatureRecord.keyId !== catalog.keyId) {
    throw new Error(`Signature keyId "${signatureRecord.keyId}" does not match catalog keyId "${catalog.keyId}"`);
  }
  const payload = canonicalJsonBytes(catalog);
  const key = createPublicKey(publicKeyPem);
  const sigBytes = Buffer.from(signatureRecord.signature, 'base64');
  const ok = verify(null, payload, key, sigBytes);
  if (!ok) throw new Error('Ed25519 signature verification failed for scanner-catalog.json');
  for (const [appId, entry] of Object.entries(catalog.apps ?? {})) {
    for (const archive of entry.archives ?? []) {
      validateScannerDescriptor(archive.descriptor);
      const actual = descriptorSha256(archive.descriptor);
      if (actual !== archive.descriptorSha256) {
        throw new Error(`${appId} (${archive.target}): descriptorSha256 mismatch`);
      }
    }
  }
  return true;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    options: {
      out: { type: 'string' },
      catalog: { type: 'string' },
      key: { type: 'string' },
      'key-env': { type: 'string' },
      pub: { type: 'string' },
      sig: { type: 'string' },
      'private-out': { type: 'string' },
      'public-out': { type: 'string' },
      'key-id': { type: 'string', default: DEFAULT_SCANNER_KEY_ID },
      'verify-archives': { type: 'boolean', default: false },
      strict: { type: 'boolean', default: false },
      'generated-at': { type: 'string' },
    },
  });
  if (command === 'generate') {
    const catalog = await buildScannerCatalog({
      keyId: values['key-id'],
      verifyArchives: values['verify-archives'],
      strict: values.strict,
      generatedAt: values['generated-at'],
    });
    const bytes = canonicalJsonBytes(catalog);
    if (values.out) await writeFile(resolve(values.out), bytes);
    else process.stdout.write(bytes);
  } else if (command === 'keygen') {
    if (!values['private-out'] || !values['public-out']) {
      throw new Error('keygen requires --private-out and --public-out');
    }
    const pair = generateEd25519Keypair();
    await writeFile(resolve(values['private-out']), pair.privateKeyPem, { mode: 0o600 });
    await writeFile(resolve(values['public-out']), pair.publicKeyPem);
    console.log(JSON.stringify({ publicKeyHex: pair.publicKeyHex }));
  } else if (command === 'sign') {
    if (!values.catalog || (!values.key && !values['key-env']) || !values.out) {
      throw new Error('sign requires --catalog, --out, and either --key or --key-env');
    }
    const catalog = JSON.parse(await readFile(resolve(values.catalog), 'utf8'));
    const keyPem = values['key-env']
      ? process.env[values['key-env']]
      : await readFile(resolve(values.key), 'utf8');
    if (!keyPem || !keyPem.trim()) {
      throw new Error(`Signing key is empty (${values['key-env'] ? `env ${values['key-env']}` : values.key})`);
    }
    const envelope = signScannerCatalog(catalog, keyPem, { keyId: values['key-id'] });
    await writeFile(resolve(values.out), `${JSON.stringify(envelope, null, 2)}\n`);
  } else if (command === 'verify') {
    if (!values.catalog || !values.sig || !values.pub) throw new Error('verify requires --catalog, --sig and --pub');
    const catalog = JSON.parse(await readFile(resolve(values.catalog), 'utf8'));
    const sig = JSON.parse(await readFile(resolve(values.sig), 'utf8'));
    const pubPem = await readFile(resolve(values.pub), 'utf8');
    verifyScannerCatalog(catalog, sig, pubPem);
    console.log(`PASS Ed25519 verified scanner-catalog.json (${Object.keys(catalog.apps).length} apps)`);
  } else {
    throw new Error('Usage: scanner-catalog.mjs <generate|keygen|sign|verify> [options]');
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main();
