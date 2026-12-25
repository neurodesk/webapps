// Render release notes for a neurodesk-compute version from exes/compute-server/RELEASE_NOTES.md.
// Uses only Node built-ins so release jobs with a write token never install dependencies.
// Usage: node scripts/compute-release-notes.mjs <version> [--out <file>]
import { realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const DATE_VERSION = /^\d+\.\d+\.\d{8}$/;
export const COMPUTE_RELEASE_NOTES_PATH = new URL('../exes/compute-server/RELEASE_NOTES.md', import.meta.url);

export function renderComputeReleaseNotes(version, source) {
  if (!DATE_VERSION.test(version || '')) {
    throw new Error(`Expected MAJOR.MINOR.YYYYMMDD version, got ${version}`);
  }
  const normalized = source.replace(/\r\n/g, '\n');
  const marker = /^## Changes\s*$/m;
  const match = marker.exec(normalized);
  if (!match) {
    throw new Error('RELEASE_NOTES.md is missing a "## Changes" section');
  }
  const overview = normalized.slice(0, match.index).trim();
  if (!overview) {
    throw new Error('RELEASE_NOTES.md overview before "## Changes" is empty');
  }
  const changesBody = normalized.slice(match.index + match[0].length).trim();
  const parts = changesBody.split(/^### (.+)$/m);
  if (parts[0].trim()) {
    throw new Error('Unexpected text under "## Changes" before the first version heading');
  }
  const entries = new Map();
  for (let index = 1; index < parts.length; index += 2) {
    const entryVersion = parts[index].trim();
    const entryBody = (parts[index + 1] || '').trim();
    if (!DATE_VERSION.test(entryVersion)) {
      throw new Error(`Invalid version heading "### ${entryVersion}" in RELEASE_NOTES.md`);
    }
    if (entries.has(entryVersion)) {
      throw new Error(`Duplicate release notes entry for ${entryVersion}`);
    }
    if (!entryBody) {
      throw new Error(`Release notes entry for ${entryVersion} is empty`);
    }
    entries.set(entryVersion, entryBody);
  }
  const notes = entries.get(version);
  if (!notes) {
    throw new Error(`Missing release notes entry for ${version} in exes/compute-server/RELEASE_NOTES.md; add a "### ${version}" section under "## Changes"`);
  }
  return `${overview}\n\n## What is new in ${version}\n\n${notes}\n`;
}

export async function readComputeReleaseNotes(version, { path = COMPUTE_RELEASE_NOTES_PATH } = {}) {
  const source = await readFile(path, 'utf8');
  return renderComputeReleaseNotes(version, source);
}

const entryPath = process.argv[1] ? (() => {
  try {
    return realpathSync(process.argv[1]);
  } catch {
    return resolve(process.argv[1]);
  }
})() : null;

if (entryPath && import.meta.url === pathToFileURL(entryPath).href) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      file: { type: 'string' },
    },
  });
  const [version] = positionals;
  if (!version) {
    throw new Error('Usage: node scripts/compute-release-notes.mjs <version> [--out <file>]');
  }
  const rendered = await readComputeReleaseNotes(version, values.file ? { path: resolve(values.file) } : undefined);
  if (values.out) {
    await writeFile(resolve(values.out), rendered, 'utf8');
  } else {
    process.stdout.write(rendered);
  }
}
