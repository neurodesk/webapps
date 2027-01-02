import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import sourceParser from '@neurodesk/code-quality';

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
    const dir = join(root, top);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const manifest = join(dir, name, 'package.json');
      if (existsSync(manifest)) packages.set(JSON.parse(readFileSync(manifest, 'utf8')).name, join(dir, name));
    }
  }
  return packages;
}

const exportTarget = (value) => (typeof value === 'string' ? value : value?.import ?? value?.node ?? value?.default);
const exportTypesTarget = (value) => (typeof value === 'object' && value !== null && typeof value.types === 'string' ? value.types : null);

const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const TS_SOURCE_FILE = /\.[cm]?tsx?$/;
const RUNTIME_FILE = /\.[cm]?[jt]sx?$/;

function siblingDeclarationCandidates(file) {
  if (DECLARATION_FILE.test(file) || !RUNTIME_FILE.test(file)) return [];
  const stem = file.slice(0, file.lastIndexOf('.'));
  if (file.endsWith('.mjs') || file.endsWith('.mts')) return [`${stem}.d.mts`, `${stem}.d.ts`];
  if (file.endsWith('.cjs') || file.endsWith('.cts')) return [`${stem}.d.cts`, `${stem}.d.ts`];
  return [`${stem}.d.ts`];
}

function parseDeclarationSpecifiers(file) {
  let ast;
  try {
    ast = sourceParser.parse(readFileSync(file, 'utf8'), { filePath: file, sourceType: 'module' });
  } catch {
    return { specifiers: [], opaque: true };
  }
  const specifiers = [];
  let opaque = false;
  for (const comment of ast.comments ?? []) {
    if (comment.type !== 'Line' || !/^\s*\/\s*</.test(comment.value)) continue;
    const refPath = comment.value.match(/^\s*\/\s*<reference\s+path\s*=\s*['"]([^'"]+)['"]\s*\/>/i);
    if (refPath) {
      const target = refPath[1];
      specifiers.push(target.startsWith('.') ? target : `./${target}`);
    } else {
      opaque = true;
    }
  }
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if ((node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') && node.source) {
      if (typeof node.source.value === 'string') specifiers.push(node.source.value);
      else opaque = true;
    } else if (node.type === 'TSImportType') {
      const spec = node.source?.value ?? node.argument?.literal?.value ?? node.parameter?.literal?.value;
      if (typeof spec === 'string') specifiers.push(spec);
      else opaque = true;
    } else if (node.type === 'ImportExpression') {
      if (node.source?.type === 'Literal' && typeof node.source.value === 'string') specifiers.push(node.source.value);
      else opaque = true;
    } else if (node.type === 'TSImportEqualsDeclaration' && node.moduleReference?.type === 'TSExternalModuleReference') {
      if (node.moduleReference.expression?.type === 'Literal' && typeof node.moduleReference.expression.value === 'string') {
        specifiers.push(node.moduleReference.expression.value);
      } else {
        opaque = true;
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'parent' || key === 'loc' || key === 'range' || key === 'tokens' || key === 'comments') continue;
      walk(value);
    }
  };
  walk(ast.body);
  return { specifiers, opaque };
}

function resolveDeclarationSpecifier(packages, specifier, from, missing) {
  if (specifier.startsWith('.')) {
    const base = resolve(dirname(from), specifier);
    const resolved = [];
    const addExisting = (candidate) => {
      if (isFile(candidate) && !resolved.includes(candidate)) resolved.push(candidate);
    };
    if (isFile(base) && (DECLARATION_FILE.test(base) || TS_SOURCE_FILE.test(base))) {
      addExisting(base);
      for (const sib of siblingDeclarationCandidates(base)) addExisting(sib);
      return resolved;
    }
    const candidates = [];
    if (base.endsWith('.js') || base.endsWith('.jsx')) {
      const stem = base.slice(0, base.lastIndexOf('.'));
      candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.d.ts`);
    } else if (base.endsWith('.mjs')) {
      const stem = base.slice(0, base.lastIndexOf('.'));
      candidates.push(`${stem}.mts`, `${stem}.d.mts`, `${stem}.d.ts`);
    } else if (base.endsWith('.cjs')) {
      const stem = base.slice(0, base.lastIndexOf('.'));
      candidates.push(`${stem}.cts`, `${stem}.d.cts`, `${stem}.d.ts`);
    }
    for (const stem of [base, join(base, 'index')]) {
      for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.d.mts', '.d.cts']) candidates.push(stem + ext);
    }
    for (const candidate of candidates) addExisting(candidate);
    if (!resolved.length) {
      // AllowJS bridge: follow a .js/.mjs/.cjs target that has no TS/d.ts sibling
      // so declarations reached behind it stay in the declaration closure without
      // adding runtime .js files to the returned declaration set.
      if (isFile(base) && RUNTIME_FILE.test(base)) {
        addExisting(base);
      } else {
        for (const stem of [base, join(base, 'index')]) {
          for (const ext of ['.js', '.mjs', '.cjs', '.jsx']) addExisting(stem + ext);
        }
      }
    }
    if (!resolved.length) {
      if (DECLARATION_FILE.test(base)) missing?.add(base);
      for (const candidate of candidates) {
        if (DECLARATION_FILE.test(candidate)) missing?.add(candidate);
      }
    }
    return resolved;
  }
  const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
  const dir = packages.get(name);
  if (!dir) return [];
  const manifestPath = join(dir, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const exports = exportsOf(manifest);
  const subpath = `.${specifier.slice(name.length)}`;
  let types = exportTypesTarget(exports[subpath]);
  let runtime = exportTarget(exports[subpath]);
  for (const [key, value] of Object.entries(exports)) {
    if (!types && !runtime && key.endsWith('*') && subpath.startsWith(key.slice(0, -1))) {
      const rest = subpath.slice(key.length - 1);
      types = exportTypesTarget(value)?.replace('*', rest) ?? null;
      runtime = exportTarget(value)?.replace('*', rest) ?? null;
    }
  }
  if (!types && subpath === '.') {
    types = typeof manifest.types === 'string' ? manifest.types : typeof manifest.typings === 'string' ? manifest.typings : null;
  }
  const resolved = [];
  if (types) {
    const abs = join(dir, types);
    if (isFile(abs)) resolved.push(abs);
    else missing?.add(abs);
  }
  if (runtime) {
    const abs = join(dir, runtime);
    if (isFile(abs) && (DECLARATION_FILE.test(abs) || TS_SOURCE_FILE.test(abs))) resolved.push(abs);
    for (const sib of siblingDeclarationCandidates(abs)) {
      if (isFile(sib)) resolved.push(sib);
    }
  }
  return resolved;
}

// Every declaration file (.d.ts/.d.mts/.d.cts) reached from `seeds` (declaration
// entry points and/or runtime files whose sibling declarations TypeScript loads),
// using AST specifier extraction. `opaque` is true when any reached declaration
// cannot be parsed or contains an unresolvable directive/dynamic import.
export function declarationClosureDetailed(root, seeds, { missing = false } = {}) {
  const absent = missing ? new Set() : null;
  const packages = workspacePackages(root);
  const pending = [];
  const seen = new Set();
  let opaque = false;
  for (const seed of seeds) {
    const abs = resolve(root, seed);
    if (DECLARATION_FILE.test(abs)) {
      if (isFile(abs)) pending.push(abs);
      else absent?.add(abs);
    } else if (TS_SOURCE_FILE.test(abs) && isFile(abs)) {
      pending.push(abs);
      for (const sib of siblingDeclarationCandidates(abs)) {
        if (isFile(sib)) pending.push(sib);
      }
    } else {
      for (const sib of siblingDeclarationCandidates(abs)) {
        if (isFile(sib)) pending.push(sib);
      }
    }
  }
  while (pending.length) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!RUNTIME_FILE.test(file)) continue;
    const parsed = parseDeclarationSpecifiers(file);
    if (parsed.opaque) opaque = true;
    for (const specifier of parsed.specifiers) {
      if (specifier.startsWith('#')) {
        opaque = true;
        continue;
      }
      for (const next of resolveDeclarationSpecifier(packages, specifier, file, absent)) {
        if (!seen.has(next)) pending.push(next);
      }
    }
  }
  const files = [...seen, ...(absent ?? [])]
    .filter((file) => DECLARATION_FILE.test(file))
    .map((file) => relative(root, file).split('\\').join('/'))
    .sort();
  return { files, opaque };
}

export function declarationClosure(root, seeds, options = {}) {
  return declarationClosureDetailed(root, seeds, options).files;
}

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
