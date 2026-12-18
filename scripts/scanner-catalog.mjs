#!/usr/bin/env node
// Build, sign (Ed25519) and verify the external scanner-catalog.json that binds
// neurodesk/webapps CLI archive digests to their resolved scanner.json descriptors.
// Uses only Node built-ins (node:crypto Ed25519) so release jobs need no extra packages.
//
// Usage:
//   node scripts/scanner-catalog.mjs generate --out scanner-catalog.json [--key-id neurodesk-scanner-2026]
//   node scripts/scanner-catalog.mjs keygen --private-out key.pem --public-out pub.pem
//   node scripts/scanner-catalog.mjs sign --catalog scanner-catalog.json --key key.pem --out scanner-catalog.json.sig [--key-id neurodesk-scanner-2026]
//   node scripts/scanner-catalog.mjs verify --catalog scanner-catalog.json --sig scanner-catalog.json.sig --pub pub.pem
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { nativeReleases, portableSpecs } from './lib/native-releases.mjs';
import {
  buildScannerDescriptor,
  canonicalJsonBytes,
  descriptorSha256,
  validateScannerDescriptor,
} from './lib/scanner-descriptor.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
export const SCANNER_CATALOG_SCHEMA_VERSION = 1;

export async function buildScannerCatalog({ root = repoRoot, standalone, keyId = 'neurodesk-scanner-2026' } = {}) {
  const catalog = standalone ?? JSON.parse(await readFile(join(root, 'registry/standalone.json'), 'utf8'));
  const specs = await portableSpecs(root);
  const natives = nativeReleases(specs);
  const apps = {};

  for (const [appId, entry] of Object.entries(catalog.apps ?? {})) {
    let contract;
    try {
      contract = JSON.parse(await readFile(join(root, 'apps', appId, 'automation.json'), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    const op = contract.operations?.[contract.defaultOperation];
    if (!op?.scanner) continue;

    const sources = natives.get(appId) ?? [];
    const archives = [];
    for (const download of entry.downloads ?? []) {
      if (download.kind !== 'cli') continue;
      if (!['linux-x64', 'windows-x64'].includes(download.platform)) continue;
      const source = sources.find((src) => src.targets.includes(download.platform));
      const specTarget = source?.spec?.targets?.[download.platform];
      const executable = specTarget?.executable ?? (download.platform === 'windows-x64' ? `${appId}.exe` : appId);
      const archiveLayout = source?.portable === false ? 'flat' : 'single-top-dir';
      const notices = source?.portable === false
        ? ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']
        : ['LICENSE', 'NOTICE'];
      const descriptor = buildScannerDescriptor({
        contract,
        version: download.version,
        target: download.platform,
        executable,
        archiveLayout,
        notices,
      });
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

  return {
    schemaVersion: SCANNER_CATALOG_SCHEMA_VERSION,
    repository: catalog.repository ?? 'neurodesk/webapps',
    keyId,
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

export function signScannerCatalog(catalog, privateKeyPem, { keyId = catalog.keyId ?? 'neurodesk-scanner-2026' } = {}) {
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
  if (!signatureRecord || signatureRecord.algorithm !== 'ed25519' || typeof signatureRecord.signature !== 'string') {
    throw new Error('Invalid scanner catalog signature envelope');
  }
  if (catalog?.keyId && signatureRecord.keyId && signatureRecord.keyId !== catalog.keyId) {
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
      pub: { type: 'string' },
      sig: { type: 'string' },
      'private-out': { type: 'string' },
      'public-out': { type: 'string' },
      'key-id': { type: 'string', default: 'neurodesk-scanner-2026' },
    },
  });
  if (command === 'generate') {
    const catalog = await buildScannerCatalog({ keyId: values['key-id'] });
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
    if (!values.catalog || !values.key || !values.out) throw new Error('sign requires --catalog, --key and --out');
    const catalog = JSON.parse(await readFile(resolve(values.catalog), 'utf8'));
    const keyPem = await readFile(resolve(values.key), 'utf8');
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
