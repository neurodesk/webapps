import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, globSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
export const STAMP_DIR = '.wasm-stamps';

// Never include 'wasm' here: Rust binding crates live at exes/*/wasm.
// Generated output directories are excluded by exact relative path per spec instead.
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
]);

const BUILD_FLAG_ENV_KEYS = [
  'RUSTFLAGS',
  'CARGO_ENCODED_RUSTFLAGS',
  'CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS',
  'CARGO_BUILD_RUSTFLAGS',
];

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

export function toolVersionsFor(toolchain, { useRustup = toolchain !== 'stable' } = {}) {
  const rustc = useRustup
    ? readToolVersion('rustup', ['run', toolchain, 'rustc', '-V'])
    : readToolVersion('rustc', ['-V']);
  return {
    toolchain,
    useRustup,
    rustc,
    wasmPack: readToolVersion('wasm-pack', ['--version']),
    wasmOpt: readToolVersion('wasm-opt', ['--version']),
    wasmBindgen: readToolVersion('wasm-bindgen', ['--version']),
  };
}

function normalizeRel(filePath) {
  return filePath.split('\\').join('/').replace(/\/+$/, '');
}

function isUnderOutputDir(relPath, excludedPrefixes) {
  return excludedPrefixes.some(prefix => relPath === prefix || relPath.startsWith(`${prefix}/`));
}

function collectFiles(absPath, rootDir, excludedPrefixes, out) {
  const rel = normalizeRel(relative(rootDir, absPath));
  if (rel && isUnderOutputDir(rel, excludedPrefixes)) return;
  const stats = statSync(absPath);
  if (stats.isFile()) {
    out.push(rel);
    return;
  }
  if (!stats.isDirectory()) return;
  const entries = readdirSync(absPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const child = join(absPath, entry.name);
    const childRel = normalizeRel(relative(rootDir, child));
    if (isUnderOutputDir(childRel, excludedPrefixes)) continue;
    if (entry.isDirectory()) collectFiles(child, rootDir, excludedPrefixes, out);
    else if (entry.isFile()) out.push(childRel);
  }
}

function sha256File(absPath) {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex');
}

function resolveRequiredOutputs(spec, root) {
  const outputs = new Set(spec.requiredOutputs ?? []);
  for (const pattern of spec.requiredGlobs ?? []) {
    const matches = globSync(pattern, { cwd: root }).map(normalizeRel).sort();
    if (matches.length === 0) {
      return { ok: false, reason: `no output matches ${pattern}`, outputs: [] };
    }
    for (const match of matches) outputs.add(match);
  }
  return { ok: true, outputs: [...outputs].sort() };
}

function relevantBuildEnv(spec, env) {
  const flags = {};
  for (const key of BUILD_FLAG_ENV_KEYS) {
    if (env[key]) flags[key] = env[key];
  }
  if (spec.toolchainEnv && env[spec.toolchainEnv]) {
    flags[spec.toolchainEnv] = env[spec.toolchainEnv];
  }
  return flags;
}

export function computeWasmDigest(spec, { root = repoRoot, tools, env = process.env } = {}) {
  if (!spec?.id) throw new Error('WASM build spec requires an id');
  const excludedPrefixes = (spec.outputDirs ?? []).map(normalizeRel);
  const files = [];
  for (const rel of spec.inputs) {
    const abs = resolve(root, rel);
    if (!existsSync(abs)) throw new Error(`WASM build input missing for ${spec.id}: ${rel}`);
    collectFiles(abs, root, excludedPrefixes, files);
  }
  const unique = [...new Set(files)].sort();
  const hash = createHash('sha256');
  hash.update(`wasm-build-stamp-v2\0${spec.id}\0${process.platform}\0${process.arch}\0`);
  hash.update(`${JSON.stringify(spec)}\0`);
  const toolchain = (spec.toolchainEnv && env[spec.toolchainEnv]) || spec.toolchain;
  const useRustup = spec.useRustup ?? toolchain !== 'stable';
  const resolvedTools = tools ?? toolVersionsFor(toolchain, { useRustup });
  hash.update(`${JSON.stringify(resolvedTools)}\0`);
  hash.update(`${JSON.stringify(relevantBuildEnv(spec, env))}\0`);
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
  if (parsed?.version !== 2 || parsed?.id !== spec.id || parsed?.digest !== digest) {
    return { fresh: false, digest, reason: 'inputs or toolchain changed' };
  }
  const resolved = resolveRequiredOutputs(spec, root);
  if (!resolved.ok) {
    return { fresh: false, digest, reason: resolved.reason };
  }
  const recordedKeys = Object.keys(parsed.outputs ?? {}).sort();
  if (recordedKeys.length !== resolved.outputs.length || recordedKeys.some((key, index) => key !== resolved.outputs[index])) {
    return { fresh: false, digest, reason: 'output file set changed' };
  }
  for (const rel of resolved.outputs) {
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
  // Re-probe tools after a build in case build.sh installed wasm-bindgen during execution.
  toolVersionCache.clear();
  const digest = computeWasmDigest(spec, { root, tools, env });
  const resolved = resolveRequiredOutputs(spec, root);
  if (!resolved.ok) {
    throw new Error(`Expected WASM build output missing for ${spec.id}: ${resolved.reason}`);
  }
  const outputs = {};
  for (const rel of resolved.outputs) {
    const abs = resolve(root, rel);
    if (!existsSync(abs)) throw new Error(`Expected WASM build output missing for ${spec.id}: ${rel}`);
    outputs[rel] = sha256File(abs);
  }
  const stampFile = resolve(root, spec.stampPath);
  mkdirSync(dirname(stampFile), { recursive: true });
  writeFileSync(stampFile, `${JSON.stringify({ version: 2, id: spec.id, digest, outputs }, null, 2)}\n`);
  return digest;
}

export function combinedWasmCacheKey(specs, { root = repoRoot, toolsByTarget, env = process.env } = {}) {
  const hash = createHash('sha256');
  hash.update('wasm-outputs-cache-v2\0');
  const digests = {};
  for (const id of Object.keys(specs).sort()) {
    const digest = computeWasmDigest(specs[id], { root, tools: toolsByTarget?.[id], env });
    digests[id] = digest;
    hash.update(`${id}=${digest}\0`);
  }
  return { key: hash.digest('hex').slice(0, 32), digests };
}
