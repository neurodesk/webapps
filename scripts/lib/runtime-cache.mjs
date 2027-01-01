import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeCoiServiceWorker } from './runtime-support.mjs';

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const binaryTypes = new Map([
  ['.wasm', 'application/wasm'],
  ['.onnx', 'application/octet-stream'],
  ['.data', 'application/octet-stream'],
  ['.bin', 'application/octet-stream'],
]);
const excludedDirectory = /^(?:examples?|fixtures?|patients?|inputs?|outputs?|downloads?|test(?:s)?|\.git)$/i;

const TEXT_EXTENSIONS = new Set(['.html', '.js', '.mjs', '.css']);
const RUNTIME_DIRECTORY = '_runtime';
const RUNTIME_LITERAL = /(['"`])([^'"`\n]*?_runtime\/[^'"`\n]*?)\1/g;
const RELATIVE_LITERAL = /(['"`])((?:\.\.?\/)+[^'"`\s]*?)\1/g;
const RUNTIME_MENTION = /_runtime\//g;

function posix(path) {
  return path.split(sep).join('/');
}

export async function runtimeFiles(directory, files = []) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await runtimeFiles(path, files);
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * The shared-runtime paths a text file names. Every mention of `_runtime/` must
 * sit in one string literal, so a computed reference fails the build instead of
 * shipping a site that misses the file it loads.
 */
export function runtimeReferences(source, file, siteDir) {
  const label = posix(relative(siteDir, file));
  const target = (literal) => {
    const path = literal.split(/[?#]/)[0];
    return path.startsWith('/') ? join(siteDir, path) : resolve(dirname(file), path);
  };
  // Vite's preload table is relative to the app base, one level above assets/.
  const preloadTables = [...source.matchAll(/__vite__mapDeps=\(i,m=__vite__mapDeps,d=\(m\.f\|\|\(m\.f=(\[[^\]]*\])/g)]
    .map(match => [match.index + match[0].length - match[1].length, match.index + match[0].length]);
  const references = [];
  for (const match of source.matchAll(RUNTIME_LITERAL)) {
    if (match[2].includes('${')) throw new Error(`${label}: "${match[2]}" computes a _runtime path`);
    const preload = preloadTables.some(([start, end]) => match.index > start && match.index < end);
    // Vite 6 resolves __vite__mapDeps entries against the app base (`dirname(file)/..`),
    // while Vite 5 with `base: './'` resolves them against `import.meta.url` (`dirname(file)`).
    const baseRelative = resolve(dirname(file), '..', match[2].split(/[?#]/)[0]);
    const fileRelative = target(match[2]);
    const resolved = preload && !match[2].startsWith('/') && runtimeFamily(siteDir, baseRelative)
      ? baseRelative
      : fileRelative;
    references.push({ literal: match[2], target: resolved });
  }
  const mentions = source.match(RUNTIME_MENTION)?.length ?? 0;
  const captured = references.reduce((count, { literal }) => count + (literal.match(RUNTIME_MENTION)?.length ?? 0), 0);
  if (mentions !== captured) {
    throw new Error(`${label}: ${mentions - captured} _runtime reference(s) are not plain string paths`);
  }
  // A runtime module reaches another family by a relative path that never names _runtime.
  // Paths inside its own family need nothing: a site takes a family whole. Bundled
  // modules also carry relative strings that name no file (`"../utils/common"`), so
  // such a path counts only when it names a file of the full assembly.
  const ownFamily = runtimeFamily(siteDir, file);
  if (ownFamily) {
    for (const match of source.matchAll(RELATIVE_LITERAL)) {
      const family = runtimeFamily(siteDir, target(match[2]));
      if (family && family !== ownFamily) references.push({ literal: match[2], target: target(match[2]), inferred: true });
    }
  }
  return references;
}

// A runtime family is the directory two levels below _runtime (`ort-web/1.21.0`,
// `styles/<sha256>`, `webapp-components/0.1.2`). Its files load each other by
// relative URL, so a site takes a family whole.
function runtimeFamily(siteDir, target) {
  const path = posix(relative(join(siteDir, RUNTIME_DIRECTORY), target));
  const [name, version] = path.split('/');
  if (path.startsWith('..') || !name || !version) return null;
  return join(siteDir, RUNTIME_DIRECTORY, name, version);
}

async function directFamilies(siteDir, files) {
  const families = new Set();
  for (const file of files) {
    if (!TEXT_EXTENSIONS.has(extname(file))) continue;
    for (const { literal, target, inferred } of runtimeReferences(await readFile(file, 'utf8'), file, siteDir)) {
      const family = runtimeFamily(siteDir, target);
      if (!family) throw new Error(`${posix(relative(siteDir, file))}: "${literal}" does not name a file in a ${RUNTIME_DIRECTORY} family`);
      if (inferred && !(await exists(target))) continue;
      await stat(target);
      families.add(family);
    }
  }
  return families;
}

// Cache direct edges, not partial closures, so cycles work regardless of app order.
// Each assembly/projection owns its cache: a later build can replace files in place.
export async function runtimeClosure(siteDir, files, dependencies = new Map()) {
  const families = await directFamilies(siteDir, files);
  for (const family of families) {
    if (!dependencies.has(family)) {
      const members = await runtimeFiles(family);
      dependencies.set(family, { members, references: await directFamilies(siteDir, members) });
    }
    for (const dependency of dependencies.get(family).references) families.add(dependency);
  }
  return [...families].sort();
}

async function assetEntry(file, distDir) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  const path = relative(distDir, file).split(sep).map(encodeURIComponent).join('/');
  return {
    url: path.startsWith('.') ? path : `./${path}`,
    sha256: hash.digest('hex'),
    bytes: (await stat(file)).size,
    contentType: binaryTypes.get(extname(file).toLowerCase()),
  };
}

async function directoryAssets(directory, files) {
  const assets = [];
  for (const file of files) {
    if (!binaryTypes.has(extname(file).toLowerCase())) continue;
    if (relative(directory, file).split(sep).slice(0, -1).some(name => excludedDirectory.test(name))) continue;
    assets.push(await assetEntry(file, directory));
  }
  return assets;
}

// Static worker entry points and remote threaded runtimes can require isolation
// even when there are no local binaries. Ordinary bundled JS workers do not.
// Ignore the shared shell and vendored components (which include optional probes).
async function needsIsolation(distDir, files) {
  for (const file of files) {
    const path = posix(relative(distDir, file));
    if (!/\.(?:m?js|html)$/.test(path) || /^(?:shell-adapters\/|vendor\/webapp-components\/|app-shell\.js$|coi-serviceworker\.js$)/.test(path)) continue;
    const source = await readFile(file, 'utf8');
    if (/\b(?:SharedArrayBuffer|Atomics\.wait|loadPyodide|pyodide|onnxruntime|ort\.env\.wasm|PThread)\b|wasm-simd-threaded/i.test(source)) return true;
    if (!path.startsWith('assets/') && (/\bnew\s+Worker\s*\(/.test(source) || /(?:^|[./-])worker\.m?js$/.test(path))) return true;
  }
  return false;
}

const workerScript = /<script\b[^>]*\bsrc\s*=\s*["'][^"']*coi-serviceworker\.js(?:\?[^"']*)?["']/i;
const cacheScript = '<script src="./coi-serviceworker.js" data-neurodesk-runtime-cache></script>';

export async function writeRuntimeCacheManifest({ distDir, files, sharedAssets = [], isolation = false }) {
  files ??= await runtimeFiles(distDir);
  const assets = await directoryAssets(distDir, files);
  for (const { directory, entries } of sharedAssets) {
    const prefix = relative(distDir, directory).split(sep).map(encodeURIComponent).join('/');
    for (const asset of entries) assets.push({ ...asset, url: `${prefix}/${asset.url.slice(2)}` });
  }
  assets.sort((left, right) => left.url.localeCompare(right.url));
  const manifest = { schema_version: 1, assets };
  const indexPath = join(distDir, 'index.html');
  const original = files.includes(indexPath) ? await readFile(indexPath, 'utf8') : '';
  let html = original.replace(/<meta\b[^>]*\bname=["']neurodesk-runtime-manifest["'][^>]*>\s*/gi, '')
    .replace(/\n?<script src="\.\/coi-serviceworker\.js" data-neurodesk-runtime-cache><\/script>/i, '');
  const workerPath = join(distDir, 'coi-serviceworker.js');
  const hasWorker = files.includes(workerPath);
  const previous = hasWorker ? await readFile(workerPath, 'utf8') : '';
  const rendered = previous.match(/const coiRuntimeConfig = (\{[^\n]*\});/);
  const config = rendered ? JSON.parse(rendered[1]) : {};
  const fallback = isolation || workerScript.test(html) || config.cacheRoute
    || (hasWorker && !config.runtimeCache) || (!assets.length && await needsIsolation(distDir, files));

  let manifestName;
  if (assets.length) {
    const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
    manifestName = `runtime-cache-manifest.${createHash('sha256').update(serialized).digest('hex')}.json`;
    await writeFile(join(distDir, manifestName), serialized);
    const marker = `<meta name="neurodesk-runtime-manifest" content="./${manifestName}">`;
    html = html.replace(/<head\b[^>]*>\s*/i, match => `${match.trimEnd()}\n${marker}\n`);
  }
  // Standalone, composite and projected builds may run over an earlier pass.
  for (const file of files) {
    const name = relative(distDir, file);
    if (/^runtime-cache-manifest(?:\.[a-f0-9]{64})?\.json$/.test(name) && name !== manifestName) await rm(file);
  }
  if (fallback || assets.length) {
    if (config.runtimeCache && !config.cacheRoute) delete config.alwaysRegister;
    delete config.runtimeCache;
    if (assets.length) Object.assign(config, { alwaysRegister: true, runtimeCache: true });
    await writeCoiServiceWorker({ repoRoot, destination: workerPath, config });
    if (!workerScript.test(html)) {
      // The theme controller installs the WebMCP recorder first. A projected
      // Dicompare page also establishes its <base> before relative scripts.
      const script = fallback ? '<script src="./coi-serviceworker.js"></script>' : cacheScript;
      const controller = /<script\b[^>]*\bdata-neurodesk-theme-controller[^>]*>\s*<\/script>/i;
      if (controller.test(html)) html = html.replace(controller, `$&\n${script}`);
      else html = html.replace(/<\/head>/i, `${script}\n$&`);
    }
  } else if (hasWorker) {
    await rm(workerPath);
  }
  if (html !== original) await writeFile(indexPath, html);
  return manifest;
}

export async function writeCompositeRuntimeCacheManifests({ siteDist, registry, isolation = false }) {
  const dependencies = new Map();
  for (const app of registry.apps) {
    const distDir = join(siteDist, app.path);
    const files = await runtimeFiles(distDir);
    const sharedAssets = [];
    for (const directory of await runtimeClosure(siteDist, files, dependencies)) {
      const family = dependencies.get(directory);
      family.entries ??= await directoryAssets(directory, family.members);
      sharedAssets.push({ directory, entries: family.entries });
    }
    await writeRuntimeCacheManifest({
      distDir,
      files,
      sharedAssets,
      isolation: isolation || Boolean(app.app_scoped_runtime_families?.length),
    });
  }
}
