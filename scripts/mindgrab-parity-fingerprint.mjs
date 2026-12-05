#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadAppsRegistry, repoRoot } from './lib/apps-registry.mjs';
import { mindgrabParityFingerprint } from '../test-utils/shared-binary-startup.mjs';

const registry = await loadAppsRegistry();
const fingerprint = await mindgrabParityFingerprint({ dist: join(repoRoot, 'dist'), repoRoot, registry });
console.log(`MindGrab parity fingerprint: ${fingerprint}`);
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `fingerprint=${fingerprint}\n`);
}
