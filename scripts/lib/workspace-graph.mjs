import { readdirSync, readFileSync } from 'node:fs';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { parse } from 'yaml';
import { sharedModuleUsers } from './shared-module-users.mjs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import sourceParser from '@neurodesk/code-quality';

// Which apps/, packages/ and exes/ directories each workspace directory uses.
// Declared workspace dependencies are not enough: apps also reach shared code
// through relative paths in build scripts, Vite configs and Rust `#[path]`
// includes, so text references count as edges too. Root files an app reaches
// (`../../scripts/theme-app-dist.mjs`, `../../test-utils/dice.mjs`, and the
// registry files those read) are nodes of their own, followed through their
// imports to the packages they copy or bundle. SITE is a node for what ci.yml's
// site jobs run (siteJobNames), CATALOG for what its per-app jobs run.
// A false reference only widens the CI selection.

const TOP_LEVEL = ['apps', 'packages', 'exes'];
// Apps are leaves: a package that mentions an app does not use what that app uses.
const TRAVERSABLE_WORKSPACE_GROUPS = new Set(['packages', 'exes']);
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'dist-sites', 'target', '.turbo', '.vite', 'coverage', 'test-results', 'playwright-report']);
const TEXT_FILE = /\.(?:[cm]?[jt]sx?|json|html|css|rs|toml|py|sh|ya?ml)$|^Makefile$/;
const MAX_TEXT_BYTES = 1024 * 1024;
// A relative path, or a root-relative string such as 'exes/compute-server/src/x.rs'
// joined onto a computed repository root.
const REFERENCE = /(?:(?:\.\.\/)+|['"`])(packages|exes)\/([\w.-]+)/g;
// Scripts address packages from the repository root, in either form, and
// sometimes a single file in one. Put `json` before `[cm]?[jt]s` with a path
// boundary so `.json` does not truncate to `.js` and `.json.gz` does not
// truncate to `.json`; `isCompleteScriptFile` further checks quoted literals.
const SCRIPT_REFERENCE = /\b(packages|exes)(?:\/|['"],\s*['"])([\w.-]+)((?:\/[\w.-]+)*\/[\w.-]+\.(?:json|[cm]?[jt]s|md)(?=[\s'"`),;:\]}]|$))?/g;
// Documentation counts only where code reads that exact file.
const DOCUMENT_REFERENCE = /\b((?:packages|exes)\/[\w.-]+\/(?:[\w.-]+\/)*[\w.-]+\.md)\b/g;
// A package's own tests change no app unless an app reads from them.
const PACKAGE_TESTS = /(?:\.\.\/)+(packages\/[\w.-]+\/tests?)\//g;
const BARE_IMPORT = /\bfrom\s+['"]((?:@[\w.-]+\/)?[\w.-]+)/g;
// Match both a single path and join(root, 'registry', 'offline-assets.…').
const OFFLINE_INVENTORY = /offline-assets\.(?:sources|lock)\.json/;
const ROOT_FILE = String.raw`[\w./-]+\.(?:[cm]?[jt]s|json|ya?ml)`;
const ROOT_PATH = new RegExp(String.raw`(?:\.\.\/)+((?:scripts|test-utils|registry|test)\/${ROOT_FILE})\b`, 'g');
// Root files name each other relative to themselves or from the repository root.
const ROOT_IMPORT = new RegExp(String.raw`['"\`](\.\.?\/${ROOT_FILE})['"\`]`, 'g');
const ROOT_NAMED = new RegExp(String.raw`(?:^|[\s'"\`(=])((?:scripts|test-utils|registry|test)\/${ROOT_FILE})\b|['"](registry|test-utils)['"],\s*['"](${ROOT_FILE})['"]`, 'gm');
const ROOT_GLOB = /['"`]((?:scripts|test-utils|test)\/[\w/-]+)\/[^'"`]*\*[^'"`]*['"`]/g;
const ROOT_DIRS = ['scripts/', 'test-utils/', 'registry/', 'test/', 'packages/', 'exes/'];
const ROOT_CONFIG = /^[\w.-]+\.(?:[cm]?[jt]s|json)$/;
const SOURCE_FILE = /\.[cm]?[jt]s$/;
// A whole line that is a `//` comment. Triple-slash lines stay: TypeScript's
// `/// <reference path>` directives are compiler inputs.
const LINE_COMMENT = /^[ \t]*\/\/(?!\/).*$/gm;
const ROOT_SCRIPT_CALL = /\bpnpm (?:run )?([\w:-]+)/g;
// An app's code names a file of another app or a root model manifest by a
// relative path: a kit its build stages, a fixture its tests read, or an
// imported `models/*.manifest.json`.
const APP_CODE = /\.[cm]?[jt]sx?$/;
const RELATIVE_PATH = /(['"`])((?:\.\.\/)+[^'"`\s$]*)\1/g;
// Lint and mutation-testing configs: their own workflows read them, composite-site never does.
export const INDEPENDENT_CONFIG = /^(?:eslint|knip|stryker)\.config\.m?js$/;
export const CATALOG = '(catalog)';
export const SITE = '(site)';
// The ci.yml jobs that test the selected apps, alone or in batches.
export const CATALOG_JOBS = ['app-tests', 'app-tests-batch', 'browser-e2e', 'browser-e2e-batch', 'browser-e2e-gpu'];

// ci.yml's site jobs: composite-site, which builds the site, every job that
// waits for a site job (the site-* checks of that build, agent-interactions)
// and agent-interactions, which older layouts ran inside composite-site.
export function siteJobNames(ci) {
  const jobs = ci?.jobs ?? {};
  const names = ['composite-site'];
  if (Object.hasOwn(jobs, 'agent-interactions')) names.push('agent-interactions');
  for (let added = true; added;) {
    added = false;
    for (const [name, job] of Object.entries(jobs)) {
      // The ready check reads results, never the composite build.
      if (name === 'ready-ci' || names.includes(name) || ![job?.needs ?? []].flat().some((need) => names.includes(need))) continue;
      names.push(name);
      added = true;
    }
  }
  return names;
}

// Root files a set of CI commands names, following `pnpm <root script>` calls.
function namedByCommands(commands, rootScripts) {
  const named = new Set();
  const pending = [...commands];
  const expanded = new Set();
  while (pending.length) {
    const command = pending.pop();
    for (const match of command.matchAll(ROOT_NAMED)) if (match[1]) named.add(match[1]);
    for (const [, script] of command.matchAll(ROOT_SCRIPT_CALL)) {
      if (!expanded.has(script)) {
        expanded.add(script);
        if (rootScripts[script]) pending.push(rootScripts[script]);
      }
    }
  }
  return { named, expanded };
}
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

function withoutLineComments(source, file) {
  let comments;
  try {
    comments = sourceParser.parse(source, { filePath: file, sourceType: 'module' }).comments;
  } catch {
    return source;
  }
  const starts = new Set(comments.filter(({ type }) => type === 'Line').map(({ range }) => range[0]));
  return source.replace(LINE_COMMENT, (line, offset) => starts.has(offset + line.indexOf('//')) ? '' : line);
}

async function listDirs(path) {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

async function* textFiles(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) yield* textFiles(join(dir, entry.name));
    } else if (entry.isFile() && TEXT_FILE.test(entry.name)) {
      yield join(dir, entry.name);
    }
  }
}

function exists(path) {
  return stat(path).then(() => true, () => false);
}

// Regular file with no symlink at the leaf or any intermediate path component.
async function isRegularUnlinkedFile(root, target) {
  if (target.split('/').some((segment) => segment === '.' || segment === '..')) return false;
  const full = join(root, target);
  const entry = await lstat(full).catch(() => null);
  if (!entry?.isFile()) return false;
  try {
    const [realRoot, realFull] = await Promise.all([realpath(root), realpath(full)]);
    return realFull === join(realRoot, target);
  } catch {
    return false;
  }
}

// Whether a SCRIPT_REFERENCE file match ends at a real path boundary: when the
// path is opened by a quote (or uses the comma-separated join form), require the
// exact same closing quote immediately after the filename and reject computed
// path expressions (`'ref.json' + '.gz'`, `'ref.json'.concat(...)`, `${a}/ref.json`).
function isCompleteScriptFile(text, match) {
  const end = match.index + match[0].length;
  const after = text[end];
  if (after && !/[\s'"`),;:\]}]/.test(after)) return false;
  const nextToken = after ? text.slice(end + 1).match(/^\s*(.)/)?.[1] : null;
  const isComputedAfter = nextToken === '+' || nextToken === '.' || nextToken === '[';
  const sepStart = match.index + match[1].length;
  if (text[sepStart] !== '/') {
    const secondQuote = match[0].slice(match[1].length + 1).match(/['"`]/)?.[0];
    return Boolean(secondQuote && after === secondQuote && !isComputedAfter);
  }
  let i = match.index - 1;
  while (i >= 0 && /[\w./-]/.test(text[i])) i--;
  if (i >= 0 && text[i] === '}') return false;
  if (i >= 0 && (text[i] === "'" || text[i] === '"' || text[i] === '`') && (i === 0 || text[i - 1] !== '\\')) {
    if (after !== text[i] || isComputedAfter) return false;
    const prevToken = text.slice(0, i).match(/(.)\s*$/)?.[1];
    return prevToken !== '+';
  }
  return true;
}

async function readPackageJson(dir) {
  try {
    return JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

function nodeOf(root, path) {
  const [top, name] = relative(root, path).split(/[\\/]/);
  return TRAVERSABLE_WORKSPACE_GROUPS.has(top) && name ? `${top}/${name}` : null;
}

export class WorkspaceGraphConfigurationError extends Error {}

// `optionalJobs` are the CATALOG_JOBS that ci.yml may lack: a replay of a merged
// revision (scripts/app-plan-shadow.mjs) can be older than the batch jobs.
export async function loadConservativeWorkspaceGraph(root, { optionalJobs = [] } = {}) {
  const nodes = (await Promise.all(TOP_LEVEL.map(async (top) => (await listDirs(join(root, top))).map((name) => `${top}/${name}`)))).flat();
  const nodeSet = new Set(nodes);
  const manifests = new Map(await Promise.all(nodes.map(async (node) => [node, await readPackageJson(join(root, node))])));
  const nodeByPackageName = new Map([...manifests].filter(([, manifest]) => manifest?.name).map(([node, manifest]) => [manifest.name, node]));

  const edges = new Map();
  const pendingRootFiles = [];
  // App node -> the paths in other app directories or root models/*.manifest.json
  // files (including its own) that its code names by a relative path.
  const appReads = new Map();
  const offlineReaders = new Set();
  for (const node of nodes) {
    const uses = new Set();
    const manifest = manifests.get(node);
    for (const field of DEPENDENCY_FIELDS) {
      for (const [name, spec] of Object.entries(manifest?.[field] ?? {})) {
        const workspaceNode = String(spec).startsWith('workspace:') && nodeByPackageName.get(name);
        if (workspaceNode && TRAVERSABLE_WORKSPACE_GROUPS.has(workspaceNode.split('/')[0])) uses.add(workspaceNode);
        if (String(spec).startsWith('file:')) {
          const target = nodeOf(root, resolve(root, node, String(spec).slice('file:'.length)));
          if (target) uses.add(target);
        }
      }
    }
    for await (const file of textFiles(join(root, node))) {
      if ((await stat(file)).size > MAX_TEXT_BYTES) continue;
      const text = await readFile(file, 'utf8');
      if (OFFLINE_INVENTORY.test(text)) offlineReaders.add(relative(root, file).split(sep).join('/'));
      for (const [, top, name] of text.matchAll(REFERENCE)) {
        if (nodeSet.has(`${top}/${name}`)) uses.add(`${top}/${name}`);
      }
      for (const [, tests] of text.matchAll(PACKAGE_TESTS)) uses.add(tests);
      for (const [, document] of text.matchAll(DOCUMENT_REFERENCE)) uses.add(document);
      for (const [, rootFile] of text.matchAll(ROOT_PATH)) {
        uses.add(rootFile);
        pendingRootFiles.push(rootFile);
      }
      if (node.startsWith('apps/') && APP_CODE.test(file)) {
        for (const [, , path] of text.matchAll(RELATIVE_PATH)) {
          const target = relative(root, resolve(dirname(file), path)).split(sep).join('/');
          const owner = target.match(/^apps\/[^/]+/)?.[0];
          if ((owner && owner !== node && nodeSet.has(owner)) || /^models\/[^/]+\.manifest\.json$/.test(target)) {
            appReads.set(node, new Set([...(appReads.get(node) ?? []), target]));
          }
        }
      }
    }
    uses.delete(node);
    edges.set(node, uses);
  }

  const ci = parse(await readFile(join(root, '.github/workflows/ci.yml'), 'utf8'));
  // Follow the shared build for both the file graph and root script edits.
  const site = ci?.jobs?.['composite-site'];
  const builder = './.github/actions/build-composite';
  if (Array.isArray(site?.steps) && site.steps.some((step) => step.uses === builder)) {
    const action = parse(await readFile(join(root, builder, 'action.yml'), 'utf8'));
    if (!Array.isArray(action?.runs?.steps) || !action.runs.steps.length) {
      throw new WorkspaceGraphConfigurationError('Missing composite build steps');
    }
    site.steps = site.steps.flatMap((step) => step.uses === builder ? action.runs.steps : [step]);
  }
  const rootScripts = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).scripts;
  const runs = (names) => names.flatMap((name) => {
    const steps = ci?.jobs?.[name]?.steps;
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new WorkspaceGraphConfigurationError(`ci.yml job ${name} has no step list; update the workspace graph's CI entry points`);
    }
    return steps.map((step) => step.run ?? '');
  }).map((run) => run.replace(/pnpm --filter \S+ (?:run )?\S+/g, ''));
  const catalogJobs = CATALOG_JOBS.filter((name) => !optionalJobs.includes(name) || Object.hasOwn(ci?.jobs ?? {}, name));
  const entries = [
    [SITE, runs(siteJobNames(ci))],
    [CATALOG, runs(catalogJobs)],
  ];
  // Root tool configs (e2e.config.ts, tsconfig.agentic.json) are read implicitly
  // by the site jobs' commands, so the site build follows them too.
  const rootConfigs = (await readdir(root)).filter((name) => /^(?:[\w-]+\.config\.[cm]?[jt]s|tsconfig[\w.-]*\.json)$/.test(name) && !INDEPENDENT_CONFIG.test(name));
  const rootScriptsRun = new Map();
  for (const [node, commands] of entries) {
    const { named, expanded } = namedByCommands(commands, rootScripts);
    if (node === SITE) for (const config of rootConfigs) named.add(config);
    edges.set(node, named);
    rootScriptsRun.set(node, expanded);
    pendingRootFiles.push(...named);
  }

  while (pendingRootFiles.length) {
    const file = pendingRootFiles.pop();
    if (edges.has(file)) continue;
    const uses = new Set();
    edges.set(file, uses);
    if (!SOURCE_FILE.test(file)) continue;
    const source = await readFile(join(root, file), 'utf8').catch(() => null);
    if (source === null) continue;
    const text = withoutLineComments(source, file);
    if (OFFLINE_INVENTORY.test(text)) offlineReaders.add(file);
    for (const match of text.matchAll(SCRIPT_REFERENCE)) {
      const [, top, name, inner] = match;
      if (!nodeSet.has(`${top}/${name}`)) continue;
      const target = inner && isCompleteScriptFile(text, match) && `${top}/${name}${inner}`;
      if (target && await isRegularUnlinkedFile(root, target)) {
        uses.add(target);
        pendingRootFiles.push(target);
      } else {
        uses.add(`${top}/${name}`);
      }
    }
    for (const [, name] of text.matchAll(BARE_IMPORT)) {
      if (nodeByPackageName.has(name)) uses.add(nodeByPackageName.get(name));
    }
    const imports = [...text.matchAll(ROOT_IMPORT)].map(([, path]) => relative(root, resolve(root, dirname(file), path)).split(sep).join('/'));
    const named = [...text.matchAll(ROOT_NAMED)].map(([, path, dir, name]) => path ?? `${dir}/${name}`);
    for (const [, directory] of text.matchAll(ROOT_GLOB)) {
      if (!await exists(join(root, directory))) continue;
      for await (const path of textFiles(join(root, directory))) named.push(relative(root, path).split(sep).join('/'));
    }
    for (const target of [...imports, ...named]) {
      if ((ROOT_DIRS.some((dir) => target.startsWith(dir)) || ROOT_CONFIG.test(target)) && target !== file) {
        uses.add(target);
        pendingRootFiles.push(target);
      }
    }
  }
  // `moduleUsers(path, manifest)`: the nodes that load one module of a shared
  // package (`packages/components`, `packages/genomics-core`,
  // `packages/microscopy-core`, `packages/runtime-support`), or null for a file the planner ties to the
  // whole package. `manifest` carries `{ before, after }` (or `{ unreadable }`)
  // for shared `.d.ts` declarations so base-side ambient removals fail closed.
  // `appReaders(path)`: the app ids whose code names `path`, or a directory
  // holding it, in another app's directory, or names an exact root
  // `models/*.manifest.json` file (including its own). `appsNaming(identifier)`:
  // the app ids whose code names `identifier`, read on first use.
  let moduleUsers;
  // The root package.json scripts each ci.yml job runs, directly or through
  // other scripts (`pnpm <script>`; a package's own scripts are not root ones).
  const jobScripts = new Map(Object.entries(ci?.jobs ?? {}).map(([id, job]) => [id, namedByCommands(
    (Array.isArray(job?.steps) ? job.steps : []).map((step) => String(step?.run ?? '').replace(/pnpm --filter \S+ (?:run )?\S+/g, '')),
    rootScripts,
  ).expanded]));
  const naming = new Map();
  let computeShellCache;
  const graph = {
    root,
    offlineReaders,
    nodes: Object.freeze(nodes),
    edges,
    rootScriptsRun,
    jobScripts,
    moduleUsers: (path, manifest) => (moduleUsers ??= sharedModuleUsers(root, graph))(path, manifest),
    appReaders: (path) => [...appReads]
      .filter(([, targets]) => [...targets].some((target) => path === target || path.startsWith(`${target}/`)))
      .map(([node]) => node.slice('apps/'.length)),
    appsNaming: (identifier) => {
      if (!naming.has(identifier)) naming.set(identifier, appsNamingIdentifier(root, nodes, identifier));
      return naming.get(identifier);
    },
    computeShellApps: () => {
      if (computeShellCache === undefined) {
        try {
          const catalog = JSON.parse(readFileSync(join(root, 'registry/standalone.json'), 'utf8'));
          computeShellCache = Object.entries(catalog?.apps ?? {})
            .filter(([, entry]) => Boolean(entry?.computeServer || entry?.pacsGateway))
            .map(([id]) => id);
        } catch {
          computeShellCache = null;
        }
      }
      return computeShellCache;
    },
  };
  return Object.freeze(graph);
}

function appsNamingIdentifier(root, nodes, identifier) {
  const word = new RegExp(String.raw`\b${identifier}\b`);
  const names = (dir) => readdirSync(dir, { withFileTypes: true }).some((entry) => {
    if (entry.isDirectory()) {
      // vendor-components.mjs copies every shared module, including functions
      // the app never calls. Other vendor trees can contain checked-in code.
      if (entry.name === 'webapp-components' && /^apps\/(?:[^/]+\/web|qsmbly)\/vendor$/.test(relative(root, dir).split(sep).join('/'))) return false;
      return !SKIPPED_DIRS.has(entry.name) && names(join(dir, entry.name));
    }
    return entry.isFile() && APP_CODE.test(entry.name) && word.test(readFileSync(join(dir, entry.name), 'utf8'));
  });
  return nodes.filter((node) => node.startsWith('apps/') && names(join(root, node))).map((node) => node.slice('apps/'.length));
}

// Every directory or root file `node` uses, directly or through others.
export function reachableFrom(graph, node) {
  const seen = new Set([node]);
  const pending = [node];
  while (pending.length) {
    for (const next of graph.edges.get(pending.pop()) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        pending.push(next);
      }
    }
  }
  return seen;
}
