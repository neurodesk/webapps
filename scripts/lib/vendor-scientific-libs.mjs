// Stages the pure ESM browser trees of Neurodesk's headless scientific shared
// libraries under `<componentsSrc>/_libs/<id>/` and rewrites their workspace
// bare specifiers for static, no-bundler apps and the composite runtime store.
import { existsSync } from 'node:fs';
import { cp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

export const SCIENTIFIC_LIB_DIRS = Object.freeze([
  'nifti-io',
  'image-ops',
  'math-fit',
  'onnx-inference',
]);

function posix(path) {
  return path.split(sep).join('/');
}

function relativeImport(fromFile, targetFile) {
  const rel = posix(relative(dirname(fromFile), targetFile));
  return rel.startsWith('.') ? rel : `./${rel}`;
}

function exportTarget(entry) {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object') return entry.default ?? entry.import ?? null;
  return null;
}

/**
 * Load the workspace specifier -> `<lib>/relative-inside-src` mapping for every
 * present scientific library package.
 */
export async function loadScientificLibExportMap(repoRoot) {
  const map = new Map();
  for (const id of SCIENTIFIC_LIB_DIRS) {
    const manifestPath = join(repoRoot, 'packages', id, 'package.json');
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    const pkgName = manifest.name;
    const exportsObj = typeof manifest.exports === 'string'
      ? { '.': manifest.exports }
      : manifest.exports ?? {};
    for (const [subpath, entry] of Object.entries(exportsObj)) {
      if (subpath === './node' || subpath.startsWith('./node/')) continue;
      const target = exportTarget(entry);
      if (!target || !target.startsWith('./src/')) continue;
      const specifier = subpath === '.' ? pkgName : `${pkgName}/${subpath.slice(2)}`;
      map.set(specifier, `${id}/${target.slice('./src/'.length)}`);
    }
  }
  return map;
}

async function walkJs(dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walkJs(full, out);
    else if (entry.isFile() && /\.[cm]?js$/.test(entry.name)) out.push(full);
  }
  return out;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildSpecifierRegex(specifiers) {
  const sorted = [...specifiers].sort((a, b) => b.length - a.length);
  if (!sorted.length) return null;
  const alternation = sorted.map(escapeRegExp).join('|');
  return new RegExp(`(['"])(${alternation})\\1`, 'g');
}

/**
 * Rewrite bare `@neurodesk/{nifti-io,image-ops,math-fit,onnx-inference}` imports
 * in a JS source string using a caller-provided resolver `(libRelPath) => url`.
 */
export function rewriteScientificImportsInSource(source, exportMap, resolveTarget) {
  const pattern = buildSpecifierRegex(exportMap.keys());
  if (!pattern) return source;
  return source.replace(pattern, (_match, quote, specifier) => {
    const libRelPath = exportMap.get(specifier);
    return `${quote}${resolveTarget(libRelPath)}${quote}`;
  });
}

/**
 * Copy all present scientific shared libraries into `<componentsSrc>/_libs/`
 * and rewrite bare imports across `<componentsSrc>` (including `_libs/`).
 */
export async function stageScientificLibs({ repoRoot, componentsSrc }) {
  const libsRoot = join(componentsSrc, '_libs');
  await rm(libsRoot, { recursive: true, force: true });
  for (const id of SCIENTIFIC_LIB_DIRS) {
    const srcDir = join(repoRoot, 'packages', id, 'src');
    if (!existsSync(srcDir)) continue;
    await cp(srcDir, join(libsRoot, id), {
      recursive: true,
      filter: (sourcePath) => !sourcePath.endsWith('.d.ts') && !sourcePath.endsWith(`${sep}node.js`),
    });
  }
  const exportMap = await loadScientificLibExportMap(repoRoot);
  if (!exportMap.size) return;
  for (const file of await walkJs(componentsSrc)) {
    const original = await readFile(file, 'utf8');
    const rewritten = rewriteScientificImportsInSource(
      original,
      exportMap,
      (libRelPath) => relativeImport(file, join(libsRoot, libRelPath)),
    );
    if (rewritten !== original) await writeFile(file, rewritten);
  }
}

/**
 * Rewrite bare scientific-lib and webapp-components imports inside a static app's
 * vendored package directory (`destDir`, located inside `appRoot`), spelling
 * paths through `vendor/webapp-components/src/...` so `runtime-assets.mjs`
 * redirects them to the shared `_runtime` store during composite site assembly.
 */
export async function rewriteStagedAppPackage({ repoRoot, appRoot, destDir, extraSpecifiers = {} }) {
  const exportMap = await loadScientificLibExportMap(repoRoot);
  for (const file of await walkJs(destDir)) {
    const depth = relative(appRoot, dirname(file)).split(sep).filter(Boolean).length;
    const componentsPrefix = `${'../'.repeat(depth)}vendor/webapp-components/src`;
    let source = await readFile(file, 'utf8');
    const original = source;
    source = rewriteScientificImportsInSource(
      source,
      exportMap,
      (libRelPath) => `${componentsPrefix}/_libs/${libRelPath}`,
    );
    for (const [specifier, relUnderComponents] of Object.entries(extraSpecifiers)) {
      const target = `${componentsPrefix}/${relUnderComponents.replace(/^\/+/, '')}`;
      source = source
        .replaceAll(`'${specifier}'`, `'${target}'`)
        .replaceAll(`"${specifier}"`, `"${target}"`);
    }
    if (source !== original) await writeFile(file, source);
  }
}
