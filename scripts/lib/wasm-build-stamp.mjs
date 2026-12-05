import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
export const STAMP_DIR = '.wasm-stamps';

const IGNORED_DIRS = new Set([
  '.git',
  '.turbo',
  '.wasm-build.lock',
  '.wasm-stamps',
  'dist',
  'node_modules',
  'pkg',
  'pkg-dl',
  'target',
  'wasm',
]);

const toolVersionCache = new Map();

function readToolVersion(cmd, args) {
  const key = `${cmd}\0${args.join('\0')}`;
  if (toolVersionCache.has(key)) return toolVersionCache.get(key);
  let out = '';
  try {
    out = execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    out = 'missing';
  }
  toolVersionCache.set(key, out);
  return out;
}

export function toolVersionsFor(toolchain) {
  const rustc = toolchain === 'stable'
    ? readToolVersion('rustc', ['-V'])
    : readToolVersion('rustup', ['run', toolchain, 'rustc', '-V']);
  return {
    toolchain,
    rustc,
    wasmPack: readToolVersion('wasm-pack', ['--version']),
    wasmOpt: readToolVersion('wasm-opt', ['--version']),
    wasmBindgen: readToolVersion('wasm-bindgen', ['--version']),
  };
}

function collectFiles(absPath, rootDir, out) {
  const stats = statSync(absPath);
  if (stats.isFile()) {
    out.push(relative(rootDir, absPath).split('\\').join('/'));
    return;
  }
  if (!stats.isDirectory()) return;
  const entries = readdirSync(absPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const child = join(absPath, entry.name);
    if (entry.isDirectory()) collectFiles(child, rootDir, out);
    else if (entry.isFile()) out.push(relative(rootDir, child).split('\\').join('/'));
  }
}

function sha256File(absPath) {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex');
}

export function computeWasmDigest(spec, { root = repoRoot, tools, env = process.env } = {}) {
  if (!spec?.id) throw new Error('WASM build spec requires an id');
  const files = [];
  for (const rel of spec.inputs) {
    const abs = resolve(root, rel);
    if (!existsSync(abs)) throw new Error(`WASM build input missing for ${spec.id}: ${rel}`);
    collectFiles(abs, root, files);
  }
  const unique = [...new Set(files)].sort();
  const hash = createHash('sha256');
  hash.update(`wasm-build-stamp-v1\0${spec.id}\0`);
  const toolchain = (spec.toolchainEnv && env[spec.toolchainEnv]) || spec.toolchain;
  const resolvedTools = tools ?? toolVersionsFor(toolchain);
  hash.update(`${JSON.stringify(resolvedTools)}\0`);
  for (const rel of unique) {
    hash.update(`file\0${rel}\0`);
    hash.update(readFileSync(resolve(root, rel)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function isWasmFresh(spec, { root = repoRoot, tools, env = process.env } = {}) {
  if (!spec?.id) throw new Error('WASM build spec requires an id');
  const digest = computeWasmDigest(spec, { root, tools, env });
  if (env.FORCE_WASM_REBUILD === '1') return { fresh: false, digest, reason: 'FORCE_WASM_REBUILD=1' };
  const stampFile = resolve(root, spec.stampPath);
  if (!existsSync(stampFile)) return { fresh: false, digest, reason: 'stamp missing' };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(stampFile, 'utf8'));
  } catch {
    return { fresh: false, digest, reason: 'stamp unreadable' };
  }
  if (parsed?.version !== 1 || parsed?.id !== spec.id || parsed?.digest !== digest) {
    return { fresh: false, digest, reason: 'inputs or toolchain changed' };
  }
  for (const rel of spec.requiredOutputs) {
    const abs = resolve(root, rel);
    if (!existsSync(abs)) return { fresh: false, digest, reason: `missing output ${rel}` };
    const expectedHash = parsed.outputs?.[rel];
    if (!expectedHash || sha256File(abs) !== expectedHash) {
      return { fresh: false, digest, reason: `output checksum mismatch ${rel}` };
    }
  }
  return { fresh: true, digest, reason: 'up to date' };
}

export function writeWasmStamp(spec, { root = repoRoot, tools, env = process.env } = {}) {
  if (!spec?.id) throw new Error('WASM build spec requires an id');
  const digest = computeWasmDigest(spec, { root, tools, env });
  const outputs = {};
  for (const rel of spec.requiredOutputs) {
    const abs = resolve(root, rel);
    if (!existsSync(abs)) throw new Error(`Expected WASM build output missing for ${spec.id}: ${rel}`);
    outputs[rel] = sha256File(abs);
  }
  const stampFile = resolve(root, spec.stampPath);
  mkdirSync(dirname(stampFile), { recursive: true });
  writeFileSync(stampFile, `${JSON.stringify({ version: 1, id: spec.id, digest, outputs }, null, 2)}\n`);
  return digest;
}

export function combinedWasmCacheKey(specs, { root = repoRoot, toolsByTarget, env = process.env } = {}) {
  const hash = createHash('sha256');
  hash.update('wasm-outputs-cache-v1\0');
  const digests = {};
  for (const id of Object.keys(specs).sort()) {
    const digest = computeWasmDigest(specs[id], { root, tools: toolsByTarget?.[id], env });
    digests[id] = digest;
    hash.update(`${id}=${digest}\0`);
  }
  return { key: hash.digest('hex').slice(0, 32), digests };
}
