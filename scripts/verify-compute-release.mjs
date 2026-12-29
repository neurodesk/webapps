// Verify packaged neurodesk-compute release artifacts before publishing a GitHub release.
// Uses only Node built-ins so release jobs with a write token never install dependencies.
// Usage: node scripts/verify-compute-release.mjs <directory> <version>
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeServerArchiveName, computeServerMetadataName } from './lib/standalone-import.mjs';

export async function verifyComputeReleaseDir(directory, version) {
  if (!/^\d+\.\d+\.\d{8}$/.test(version || '')) {
    throw new Error(`Expected MAJOR.MINOR.YYYYMMDD version, got ${version}`);
  }
  const archiveName = computeServerArchiveName(version);
  const checksumName = `${archiveName}.sha256`;
  const metadataName = computeServerMetadataName(version);
  const archiveBytes = await readFile(join(directory, archiveName));
  if (!archiveBytes.length) throw new Error(`${archiveName}: archive is empty`);
  const sha256 = createHash('sha256').update(archiveBytes).digest('hex');

  const checksumText = (await readFile(join(directory, checksumName), 'utf8')).replace(/\r\n/g, '\n');
  const lines = checksumText.split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length !== 1) throw new Error(`${checksumName}: expected a single checksum line`);
  const match = /^([a-f0-9]{64})\s+[ *]?(\S+)$/.exec(lines[0]);
  if (!match || match[1] !== sha256 || match[2] !== archiveName) {
    throw new Error(`${checksumName}: checksum does not match ${archiveName}`);
  }

  const meta = JSON.parse(await readFile(join(directory, metadataName), 'utf8'));
  if (
    meta?.version !== version
    || meta?.platform !== 'linux-x64'
    || meta?.archive !== archiveName
    || meta?.bytes !== archiveBytes.length
    || meta?.sha256 !== sha256
  ) {
    throw new Error(`${metadataName}: metadata does not match ${archiveName}`);
  }
  return { archiveName, checksumName, metadataName, bytes: archiveBytes.length, sha256 };
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [directory, version] = process.argv.slice(2);
  if (!directory || !version) throw new Error('Usage: node scripts/verify-compute-release.mjs <directory> <version>');
  const verified = await verifyComputeReleaseDir(resolve(directory), version);
  console.log(`verified ${verified.archiveName} (${verified.bytes} bytes, sha256 ${verified.sha256})`);
}
