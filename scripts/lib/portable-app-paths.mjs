import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { moduleClosure, packageSources } from './module-closure.mjs';

function stripJsComments(source) {
  let out = '';
  let i = 0;
  let state = 'code';
  let quote = '';
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === 'line-comment') {
      if (ch === '\n') {
        out += '\n';
        state = 'code';
      }
      i += 1;
      continue;
    }
    if (state === 'block-comment') {
      if (ch === '*' && next === '/') {
        out += '  ';
        i += 2;
        state = 'code';
      } else {
        out += ch === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }
    if (state === 'string') {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) state = 'code';
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      state = 'line-comment';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      state = 'block-comment';
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      state = 'string';
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function normalizePosix(root, absPath) {
  return relative(root, absPath).split('\\').join('/');
}

function addResolved(root, absPath, results) {
  const rel = normalizePosix(root, absPath).replace(/\/+$/, '');
  if (!rel.startsWith('apps/')) return { added: false, appRoot: false };
  const segments = rel.split('/');
  if (segments.length <= 2) return { added: false, appRoot: true };
  if (segments[2] === 'dist') return { added: false, appRoot: true };
  if (!existsSync(absPath)) return { added: false, appRoot: false };
  if (statSync(absPath).isDirectory()) {
    results.add(`${rel}/**`);
    return { added: true, appRoot: false };
  }
  results.add(rel);
  return { added: true, appRoot: false };
}

function resolveLocalModule(fromAbs, spec) {
  const base = resolve(dirname(fromAbs), spec);
  for (const candidate of [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}.ts`, join(base, 'index.js')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

// Computes the exact set of files/directories under `apps/` that a portable
// package's sources, tests, validation harnesses and release.json read.
// Returns `{ app, computed, paths }`. When `computed` is true, the package uses
// a dynamic path at the app root or a built `dist/` tree that cannot be narrowed
// safely without risking false skips.
export function portableAppPaths(root, packageDir) {
  const releasePath = join(root, packageDir, 'release.json');
  const release = existsSync(releasePath) ? JSON.parse(readFileSync(releasePath, 'utf8')) : null;
  const app = release?.app ?? null;
  const results = new Set();
  let computed = false;

  // exes/node-cli/scripts/portable_release.py reads apps/<release.app>/package.json and automation.json.
  if (app && existsSync(join(root, 'apps', app, 'package.json'))) {
    results.add(`apps/${app}/package.json`);
  }
  if (app && existsSync(join(root, 'apps', app, 'automation.json'))) {
    results.add(`apps/${app}/automation.json`);
  }

  const seeds = packageSources(root, packageDir);
  for (const file of moduleClosure(root, seeds)) {
    if (file.startsWith('apps/')) results.add(file);
  }

  const URL_LITERAL = /new\s+URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g;
  const URL_TEMPLATE = /new\s+URL\(\s*`([^`]*\$\{[^`]*)`\s*,\s*import\.meta\.url\s*\)/g;
  const RELATIVE_APPS_STRING = /['"]((?:\.\.\/)+apps\/[^'"`\s]+)['"]/g;
  const ROOT_APPS_STRING = /(?:join|resolve|readFile|readFileSync|existsSync|stat|statSync|access)\([^)]*['"](apps\/[^'"`\s]+)['"]/g;
  const LOCAL_IMPORT_OR_REQUIRE = /(?:(?:import|export)\s[^'"`;]*?from\s*|import\s*\(\s*|require\s*\(\s*)['"](\.[^'"]+)['"]/g;

  const scanned = new Set();
  const queue = [...seeds];
  const enqueue = (rel) => {
    if (!scanned.has(rel) && /\.[cm]?[jt]s$/.test(rel) && existsSync(join(root, rel))) {
      queue.push(rel);
    }
  };

  while (queue.length) {
    const seed = queue.pop();
    if (scanned.has(seed)) continue;
    scanned.add(seed);
    const absSeed = join(root, seed);
    if (!existsSync(absSeed) || !statSync(absSeed).isFile()) continue;
    const cleaned = stripJsComments(readFileSync(absSeed, 'utf8'));

    for (const match of cleaned.matchAll(URL_LITERAL)) {
      const spec = match[1];
      if (/^[a-z][\w+.-]*:/i.test(spec) || spec.startsWith('/')) continue;
      const target = resolve(dirname(absSeed), spec);
      const added = addResolved(root, target, results);
      if (added.appRoot) computed = true;
      else if (added.added) enqueue(normalizePosix(root, target));
    }

    for (const match of cleaned.matchAll(URL_TEMPLATE)) {
      const tpl = match[1];
      if (!tpl.includes('apps/') && !seed.startsWith('apps/')) continue;
      const prefix = tpl.slice(0, tpl.indexOf('${'));
      if (/^[a-z][\w+.-]*:/i.test(prefix) || prefix.startsWith('/')) continue;
      const target = resolve(dirname(absSeed), prefix);
      const rel = normalizePosix(root, target).replace(/\/+$/, '');
      if (!rel.startsWith('apps/')) continue;
      const segments = rel.split('/');
      if (segments.length <= 2 || segments[2] === 'dist') {
        computed = true;
      } else if (existsSync(target) && statSync(target).isDirectory()) {
        results.add(`${rel}/**`);
      } else {
        computed = true;
      }
    }

    for (const match of cleaned.matchAll(RELATIVE_APPS_STRING)) {
      const target = resolve(dirname(absSeed), match[1]);
      const added = addResolved(root, target, results);
      if (added.appRoot) computed = true;
      else if (added.added) enqueue(normalizePosix(root, target));
    }

    for (const match of cleaned.matchAll(ROOT_APPS_STRING)) {
      const target = join(root, match[1]);
      const added = addResolved(root, target, results);
      if (added.appRoot) computed = true;
      else if (added.added) enqueue(normalizePosix(root, target));
    }

    // Follow local imports and CommonJS require() inside discovered apps/ scripts.
    if (seed.startsWith('apps/')) {
      // An app script that resolves `..` up to the app root (e.g. a worker harness
      // reading `web/models` and `web/js/inference-worker.js`) cannot be narrowed safely.
      if (/(?:resolve|join)\(\s*__dirname\s*,\s*['"]\.\.(?:\/['"]|['"])/.test(cleaned)) {
        computed = true;
      }
      for (const match of cleaned.matchAll(LOCAL_IMPORT_OR_REQUIRE)) {
        const target = resolveLocalModule(absSeed, match[1]);
        if (!target) continue;
        const added = addResolved(root, target, results);
        if (added.appRoot) computed = true;
        else if (added.added) enqueue(normalizePosix(root, target));
      }
    }
  }

  // Collapse individual files already covered by a dir/** entry.
  const dirPrefixes = [...results].filter((entry) => entry.endsWith('/**')).map((entry) => entry.slice(0, -2));
  const paths = [...results]
    .filter((entry) => entry.endsWith('/**') || !dirPrefixes.some((prefix) => entry.startsWith(prefix)))
    .sort();

  return { app, computed, paths };
}
