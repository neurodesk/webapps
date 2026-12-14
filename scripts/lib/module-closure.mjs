import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

// The files a workspace package's command line and Node entry points load,
// outside the package itself: static and literal dynamic imports, followed
// through relative paths and workspace packages' `exports`. Native and CLI
// workflows filter on these so that a change to a dependency runs them.
// It is a lower bound: computed specifiers and non-import reads are not seen.

// Imports, plus files loaded through `new URL('file', import.meta.url)`:
// workers, WebAssembly and data next to the module.
const IMPORT = /(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]|new\s+URL\(\s*['"]((?![a-z][\w+.-]*:|\/)[^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g;
// Entry points a command line or its Node API starts from, besides `bin`.
const NODE_ENTRIES = ['./node', '.'];
const SOURCE_ENTRIES = ['src/node.js', 'src/index.js'];

function workspacePackages(root) {
  const packages = new Map();
  for (const top of ['packages', 'exes']) {
    for (const name of readdirSync(join(root, top))) {
      const manifest = join(root, top, name, 'package.json');
      if (existsSync(manifest)) packages.set(JSON.parse(readFileSync(manifest, 'utf8')).name, join(root, top, name));
    }
  }
  return packages;
}

const exportTarget = (value) => (typeof value === 'string' ? value : value?.import ?? value?.node ?? value?.default);

function exportsOf(manifest) {
  if (typeof manifest.exports === 'string') return { '.': manifest.exports };
  return manifest.exports ?? { '.': manifest.main ?? './index.js' };
}

const isFile = (path) => existsSync(path) && statSync(path).isFile();

// `missing` collects targets that do not exist: a deleted file is still a
// dependency of the module that names it.
function resolveSpecifier(packages, specifier, from, missing) {
  if (specifier.startsWith('.')) {
    const base = resolve(dirname(from), specifier);
    if (isFile(base)) return [base];
    // A TypeScript import can name the emitted JS file. Include the source
    // spelling in missing targets too, so deleting it still selects its users.
    missing?.add(base);
    const candidates = [];
    if (base.endsWith('.js') || base.endsWith('.jsx')) {
      const stem = base.slice(0, base.lastIndexOf('.'));
      candidates.push(`${stem}.ts`, `${stem}.tsx`);
    } else if (/\.[cm]js$/.test(base)) {
      candidates.push(base.slice(0, -2) + 'ts');
    }
    for (const stem of [base, join(base, 'index')]) {
      for (const ext of ['.js', '.mjs', '.ts', '.tsx', '.jsx']) candidates.push(stem + ext);
    }
    const file = candidates.find(isFile);
    if (!file) for (const candidate of candidates) missing?.add(candidate);
    return file ? [file] : [];
  }
  const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
  const dir = packages.get(name);
  if (!dir) return [];
  const manifest = join(dir, 'package.json');
  const exports = exportsOf(JSON.parse(readFileSync(manifest, 'utf8')));
  const subpath = `.${specifier.slice(name.length)}`;
  let target = exportTarget(exports[subpath]);
  for (const [key, value] of Object.entries(exports)) {
    if (!target && key.endsWith('*') && subpath.startsWith(key.slice(0, -1))) {
      target = exportTarget(value)?.replace('*', subpath.slice(key.length - 1));
    }
  }
  if (target && !isFile(join(dir, target))) missing?.add(join(dir, target));
  return target && isFile(join(dir, target)) ? [manifest, join(dir, target)] : [manifest];
}

// Every file the seed files load, seeds included, as repository paths. With
// `missing`, also the paths they name that do not exist.
export function moduleClosure(root, seeds, { missing = false } = {}) {
  const absent = missing ? new Set() : null;
  const packages = workspacePackages(root);
  const named = seeds.map((file) => resolve(root, file));
  // A deleted seed is still what its caller runs.
  for (const file of named) if (!isFile(file)) absent?.add(file);
  const pending = named.filter(isFile);
  const seen = new Set();
  while (pending.length) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    for (const match of readFileSync(file, 'utf8').matchAll(IMPORT)) {
      // A URL string is always relative to the module, with or without ./.
      const specifier = match[4] ? (match[4].startsWith('.') ? match[4] : `./${match[4]}`) : match[1] ?? match[2] ?? match[3];
      for (const next of resolveSpecifier(packages, specifier, file, absent)) {
        if (!seen.has(next)) pending.push(next);
      }
    }
  }
  return [...seen, ...(absent ?? [])].map((file) => relative(root, file).split('\\').join('/')).sort();
}

const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'target', '.turbo', '.vite', 'coverage', 'test-results', 'playwright-report']);

// Every script in a package: its command line, tests, validation harnesses and
// browser pages' modules. What a workflow runs from a package starts at one.
export function packageSources(root, packageDir) {
  const sources = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(join(directory, entry.name));
      } else if (/\.[cm]?[jt]s$/.test(entry.name)) {
        sources.push(relative(root, join(directory, entry.name)).split('\\').join('/'));
      }
    }
  };
  walk(join(root, packageDir));
  return sources.sort();
}

export function commandLineClosure(root, packageDir) {
  const directory = join(root, packageDir);
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  const bins = typeof manifest.bin === 'string' ? [manifest.bin] : Object.values(manifest.bin ?? {});
  const exports = exportsOf(manifest);
  const seeds = [...bins, ...NODE_ENTRIES.map((key) => exportTarget(exports[key])), ...SOURCE_ENTRIES]
    .filter(Boolean)
    .map((file) => join(directory, file));
  return moduleClosure(root, seeds).filter((file) => !file.startsWith(`${packageDir}/`));
}

// A dependency's package.json that only gained `exports` entries resolves
// every existing import as before. Anything else may not.
export function onlyAddsExports({ before, after }) {
  let old;
  let now;
  try {
    [old, now] = [JSON.parse(before), JSON.parse(after)];
  } catch {
    return false;
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const fields = new Set([...Object.keys(old), ...Object.keys(now)]);
  if ([...fields].some((field) => field !== 'exports' && !same(old[field], now[field]))) return false;
  const [was, is] = [old.exports, now.exports];
  if (!was || !is || typeof was !== 'object' || typeof is !== 'object') return false;
  // A pattern entry can be shadowed by a more specific addition.
  if (Object.keys(was).some((key) => key.includes('*'))) return false;
  return Object.keys(was).every((key) => same(was[key], is[key]));
}

// A manifest whose only change is its `version`: what a release writes into a
// package that nothing else changed in. The portable packager writes each
// bundled workspace package's version into its notices, and nothing else
// reads another package's version.
export function onlyBumpsVersion({ before, after }) {
  let old;
  let now;
  try {
    [old, now] = [JSON.parse(before), JSON.parse(after)];
  } catch {
    return false;
  }
  return old.version !== now.version && JSON.stringify({ ...old, version: null }) === JSON.stringify({ ...now, version: null });
}
