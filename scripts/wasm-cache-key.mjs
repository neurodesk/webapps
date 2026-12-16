#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WASM_SPEC as fastprep } from '../packages/fastprep/scripts/build-wasm.mjs';
import { WASM_SPEC as greedy } from '../packages/greedy/scripts/build-wasm.mjs';
import { WASM_SPEC as pepolar } from '../packages/pepolar/scripts/build-wasm.mjs';
import { WASM_SPEC as shoreline } from '../packages/shoreline/scripts/build-wasm.mjs';
import { WASM_SPEC as syncro } from '../packages/syncro/scripts/build-wasm.mjs';
import { WASM_SPEC as qsmbly } from '../apps/qsmbly/scripts/build-wasm.mjs';
import { combinedWasmCacheKey, isWasmFresh, STAMP_DIR } from './lib/wasm-build-stamp.mjs';

export const WASM_BUILDS = Object.freeze({
  greedy,
  syncro,
  fastprep,
  shoreline,
  pepolar,
  qsmbly,
});

export function selectWasmBuilds(onlyArg) {
  if (!onlyArg) return WASM_BUILDS;
  const ids = onlyArg.split(',').map((id) => id.trim()).filter(Boolean);
  if (!ids.length) throw new Error('--only requires at least one WASM build id');
  const selected = {};
  for (const id of ids) {
    if (!Object.hasOwn(WASM_BUILDS, id)) {
      throw new Error(`Unknown WASM build id in --only: ${id} (expected one of ${Object.keys(WASM_BUILDS).join(', ')})`);
    }
    selected[id] = WASM_BUILDS[id];
  }
  return Object.freeze(selected);
}

function parseOnlyArg(argv) {
  const index = argv.indexOf('--only');
  if (index === -1) return null;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error('--only requires a value');
  return value;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const builds = selectWasmBuilds(parseOnlyArg(process.argv));
  if (process.argv.includes('--check-complete')) {
    const missing = [];
    for (const id of Object.keys(builds).sort()) {
      const status = isWasmFresh(builds[id]);
      if (!status.fresh) missing.push(`${id} (${status.reason})`);
    }
    const complete = missing.length === 0;
    console.log(complete
      ? 'All WASM build outputs and stamps are complete and fresh.'
      : `WASM outputs cache incomplete (skipping save): ${missing.join(', ')}`);
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `complete=${complete}\n`);
    }
    process.exit(0);
  }

  const { key, digests } = combinedWasmCacheKey(builds);
  const paths = [STAMP_DIR, ...new Set(Object.values(builds).flatMap(spec => spec.outputDirs))];
  console.log(`WASM outputs cache key: ${key}`);
  for (const [id, digest] of Object.entries(digests)) {
    console.log(`  ${id}: ${digest.slice(0, 12)}`);
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `key=${key}\n`);
    appendFileSync(process.env.GITHUB_OUTPUT, `paths<<EOF\n${paths.join('\n')}\nEOF\n`);
  }
}
