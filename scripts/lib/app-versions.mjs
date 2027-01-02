// Changesets owns dependency propagation and changelogs. Apps and their linked
// packages replace the planned semver patch with the UTC release date.
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import getReleasePlan from '@changesets/get-release-plan';
import applyReleasePlan from '@changesets/apply-release-plan';
import { read as readConfig } from '@changesets/config';
import { getPackages } from '@manypkg/get-packages';
import { repoRoot } from './apps-registry.mjs';
import { EMBEDDED_VERSION_SITES } from './embedded-version-sites.mjs';
import { listGitFilesAsync } from './repo-inventory.mjs';
import { stringLiterals } from './string-literals.mjs';

export const DATE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(\d{8})$/;
export const LINKED_PACKAGES = Object.freeze({
  '@neurodesk/ants': 'ants',
  '@neurodesk/ants-denoise': 'ants-denoise',
  '@neurodesk/aria-report': 'aria-report',
  '@neurodesk/asl-perfusion': 'asl-perfusion',
  '@neurodesk/aurora': 'aurora',
  '@neurodesk/b1-b0-mapping': 'b1-b0-mapping',
  '@neurodesk/bison': 'bison',
  '@neurodesk/brain-extraction': 'brain-extraction',
  '@neurodesk/brain2print': 'brain2print',
  '@neurodesk/brainchomp': 'brainchomp',
  '@neurodesk/brainchop': 'brainchop',
  '@neurodesk/browserqc': 'browserqc',
  '@neurodesk/brainqcnet': 'brainqcnet',
  '@neurodesk/calmar': 'calmar',
  '@neurodesk/calcium-imaging': 'calcium-imaging',
  '@neurodesk/cardiac-cine': 'cardiac-cine',
  '@neurodesk/carotid-flow': 'carotid-flow',
  '@neurodesk/cartilage-t1rho': 'cartilage-t1rho',
  '@neurodesk/cellpose': 'cellpose',
  '@neurodesk/cest-mri': 'cest-mri',
  '@neurodesk/coverage-qc': 'coverage-qc',
  '@neurodesk/dce-mri': 'dce-mri',
  '@neurodesk/deconvolution': 'deconvolution',
  '@neurodesk/deface': 'deface',
  '@neurodesk/degibbs': 'degibbs',
  '@neurodesk/denoise': 'denoise',
  '@neurodesk/derm-compare': 'derm-compare',
  '@neurodesk/dermoscope': 'dermoscope',
  '@neurodesk/dermvit': 'dermvit',
  '@neurodesk/dicompare': 'dicompare',
  '@neurodesk/nii2tvx': 'disconnectome',
  '@neurodesk/dixon-fat': 'dixon-fat',
  '@neurodesk/mri2vid': 'mri2vid',
  '@neurodesk/dsc-mri': 'dsc-mri',
  '@neurodesk/dwi2trx': 'dwi2trx',
  '@neurodesk/dwicorrect': 'dwicorrect',
  '@neurodesk/dwidenoise': 'dwidenoise',
  '@neurodesk/easy-mp2rage': 'easy-mp2rage',
  '@neurodesk/edgereg': 'edgereg',
  '@neurodesk/elastix': 'elastix',
  '@neurodesk/emg-explorer': 'emg-explorer',
  '@neurodesk/expression-de': 'expression-de',
  '@neurodesk/fastq-qc': 'fastq-qc',
  '@neurodesk/fireants': 'fireants',
  '@neurodesk/flim-phasor': 'flim-phasor',
  '@neurodesk/frap-kinetics': 'frap-kinetics',
  '@neurodesk/gliomoda': 'gliomoda',
  '@neurodesk/greedy': 'greedy',
  '@neurodesk/hippunfold': 'hippunfold',
  '@neurodesk/histo2mri': 'histo2mri',
  '@neurodesk/hmc': 'hmc',
  '@neurodesk/interval-tools': 'interval-tools',
  '@neurodesk/ivim-dki': 'ivim-dki',
  '@neurodesk/laynii': 'laynii',
  '@neurodesk/lcmodel': 'lcmodel',
  '@neurodesk/lightsheet-atlas': 'lightsheet-atlas',
  '@neurodesk/limbstack': 'limbstack',
  '@neurodesk/lst-ai': 'lst-ai',
  '@neurodesk/lung-ct-densitometry': 'lung-ct-densitometry',
  '@neurodesk/microct-bone': 'microct-bone',
  '@neurodesk/microscope-qc': 'microscope-qc',
  '@neurodesk/mt-mri': 'mt-mri',
  '@neurodesk/musclemap': 'musclemap',
  '@neurodesk/myelin-water': 'myelin-water',
  '@neurodesk/n4': 'n4',
  '@neurodesk/neuromorph': 'neuromorph',
  '@neurodesk/niimath': 'niimath',
  '@neurodesk/omezarr-convert': 'omezarr-convert',
  '@neurodesk/openads': 'openads',
  '@neurodesk/pc-flow': 'pc-flow',
  '@neurodesk/pet-kinetics': 'pet-kinetics',
  '@neurodesk/petpvc': 'petpvc',
  '@neurodesk/plasmid-verify': 'plasmid-verify',
  '@neurodesk/r2star-iron': 'r2star-iron',
  '@neurodesk/read-mapper': 'read-mapper',
  '@neurodesk/samsrf': 'samsrf',
  '@neurodesk/sdc': 'sdc',
  '@neurodesk/noddi': 'noddi',
  '@neurodesk/seedseg': 'seedseg',
  '@neurodesk/shim-toolbox': 'shim-toolbox',
  '@neurodesk/skin-chromophore': 'skin-chromophore',
  '@neurodesk/spinalcordtoolbox': 'spinalcordtoolbox',
  '@neurodesk/spot-detection': 'spot-detection',
  '@neurodesk/stardist': 'stardist',
  '@neurodesk/stitching': 'stitching',
  '@neurodesk/structure-tensor': 'structure-tensor',
  '@neurodesk/study-deidentify': 'study-deidentify',
  '@neurodesk/synthseg': 'synthseg',
  '@neurodesk/synthsr': 'synthsr',
  '@neurodesk/nesvor': 'nesvor',
  '@neurodesk/qsmbly': 'qsmbly',
  '@neurodesk/syncro': 'syncro',
  '@neurodesk/t1-mapping': 't1-mapping',
  '@neurodesk/t2-mapping': 't2-mapping',
  '@neurodesk/topofit': 'topofit',
  '@neurodesk/totalsegmentator': 'totalsegmentator',
  '@neurodesk/tractseg': 'tractseg',
  '@neurodesk/tumor-kinetics': 'tumor-kinetics',
  '@neurodesk/tumour-report': 'tumour-report',
  '@neurodesk/variant-effects': 'variant-effects',
  '@neurodesk/vcf-inspect': 'vcf-inspect',
  '@neurodesk/vesselboost': 'vesselboost',
  '@neurodesk/vesselcharter': 'vesselcharter',
  '@neurodesk/white-matter-lesions': 'white-matter-lesions',
  '@neurodesk/wound-planimetry': 'wound-planimetry',
});

export function releaseDate(now = new Date()) {
  return now.toISOString().slice(0, 10).replaceAll('-', '');
}

export function validateReleaseDate(date) {
  if (!/^\d{8}$/.test(date)) throw new Error(`Release date must be YYYYMMDD, got ${date}`);
  const parsed = new Date(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || releaseDate(parsed) !== date) {
    throw new Error(`Invalid release date: ${date}`);
  }
}

export function nextVersion(current, bump, date) {
  validateReleaseDate(date);
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(current);
  if (!match) throw new Error(`Cannot derive a date version from '${current}'`);
  let [major, minor] = [Number(match[1]), Number(match[2])];
  if (bump === 'major') {
    major += 1;
    minor = 0;
  } else if (bump === 'minor') {
    minor += 1;
  } else if (bump !== 'patch') {
    throw new Error(`Unknown bump '${bump}'`);
  }
  if (bump === 'patch' && Number(date) < Number(match[3])) {
    throw new Error(`Release date ${date} would downgrade ${current}`);
  }
  return `${major}.${minor}.${date}`;
}

/** Workspace package name → directory, for apps, packages and site workspaces. */
export async function workspacePackages(root = repoRoot) {
  const packages = new Map();
  for (const group of ['apps', 'packages', 'site/easter-eggs']) {
    const entries = await readdir(join(root, group), { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const directory = join(root, group, entry.name);
      try {
        const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
        packages.set(manifest.name, { name: manifest.name, directory, group, manifest, id: entry.name });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  return packages;
}

const BUMP_RANK = Object.freeze({ none: 0, patch: 1, minor: 2, major: 3 });

function bumpSemver(version, type) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!match) return version;
  let [major, minor, patch] = match.slice(1).map(Number);
  if (type === 'major') { major += 1; minor = 0; patch = 0; }
  else if (type === 'minor') { minor += 1; patch = 0; }
  else if (type === 'patch') { patch += 1; }
  return `${major}.${minor}.${patch}`;
}

function resolveOnlyTargets(only, packages) {
  const items = (Array.isArray(only) ? only : String(only).split(','))
    .map((item) => String(item).trim())
    .filter(Boolean);
  const scope = new Set();
  const byAppId = new Map();
  for (const pkg of packages.values()) {
    if (pkg.group === 'apps') byAppId.set(pkg.id, pkg.name);
  }
  const reverseLinked = new Map();
  for (const [linked, appId] of Object.entries(LINKED_PACKAGES)) {
    const appName = byAppId.get(appId);
    if (appName && packages.has(linked)) {
      reverseLinked.set(appName, [...(reverseLinked.get(appName) ?? []), linked]);
    }
  }
  for (const item of items) {
    const name = packages.has(item) ? item : byAppId.get(item);
    if (!name) throw new Error(`Unknown release target: ${item}`);
    scope.add(name);
    if (Object.hasOwn(LINKED_PACKAGES, name)) {
      const appName = byAppId.get(LINKED_PACKAGES[name]);
      if (appName) scope.add(appName);
    }
    for (const linked of reverseLinked.get(name) ?? []) scope.add(linked);
  }
  return scope;
}

function scopeDisplayTargets(names, packages) {
  const labels = new Set();
  for (const name of names) {
    if (Object.hasOwn(LINKED_PACKAGES, name)) {
      labels.add(LINKED_PACKAGES[name]);
    } else {
      const pkg = packages.get(name);
      labels.add(pkg?.group === 'apps' ? pkg.id : name);
    }
  }
  return [...labels].sort();
}

function buildScopedPlan(fullPlan, scope, workspace, config, packages) {
  const selected = fullPlan.changesets.filter((cs) => cs.releases.some((r) => scope.has(r.name)));
  const mixed = selected.filter((cs) => cs.releases.some((r) => !scope.has(r.name)));
  if (mixed.length) {
    const outside = new Set();
    for (const cs of mixed) {
      for (const r of cs.releases) {
        if (!scope.has(r.name)) outside.add(r.name);
      }
    }
    const widened = scopeDisplayTargets(new Set([...scope, ...outside]), packages);
    const ids = mixed.map((cs) => cs.id).join(', ');
    throw new Error(`Changeset(s) ${ids} also name packages outside --only (${[...outside].sort().join(', ')}). Re-run with --only ${widened.join(',')}`);
  }
  if (!selected.length) return { changesets: [], releases: [], preState: fullPlan.preState };

  const unselectedPackages = new Set(
    fullPlan.changesets
      .filter((cs) => !selected.includes(cs))
      .flatMap((cs) => cs.releases.map((r) => r.name)),
  );
  const byName = new Map(workspace.packages.map((pkg) => [pkg.packageJson.name, pkg]));
  const bumps = new Map();
  const changesetIds = new Map();
  const raise = (name, type) => {
    if ((BUMP_RANK[type] ?? 0) > (BUMP_RANK[bumps.get(name) ?? 'none'] ?? 0)) bumps.set(name, type);
  };
  for (const cs of selected) {
    for (const r of cs.releases) {
      raise(r.name, r.type);
      changesetIds.set(r.name, [...(changesetIds.get(r.name) ?? []), cs.id]);
    }
  }
  const propagateFixed = () => {
    let changed = false;
    for (const group of config.fixed ?? []) {
      let maxType = 'none';
      for (const name of group) {
        const type = bumps.get(name) ?? 'none';
        if (BUMP_RANK[type] > BUMP_RANK[maxType]) maxType = type;
      }
      if (maxType === 'none') continue;
      for (const name of group) {
        if (byName.has(name) && (BUMP_RANK[bumps.get(name) ?? 'none'] < BUMP_RANK[maxType])) {
          bumps.set(name, maxType);
          changed = true;
        }
      }
    }
    return changed;
  };
  const depFields = ['dependencies', 'peerDependencies', 'optionalDependencies'];
  let changed = true;
  while (changed) {
    changed = propagateFixed();
    for (const pkg of workspace.packages) {
      const name = pkg.packageJson.name;
      if (bumps.has(name)) continue;
      const dependsOnBumped = depFields.some((field) =>
        Object.keys(pkg.packageJson[field] ?? {}).some((dep) => bumps.has(dep)),
      );
      if (!dependsOnBumped) continue;
      if (unselectedPackages.has(name)) {
        const widened = scopeDisplayTargets(new Set([...scope, name]), packages);
        throw new Error(`Dependent package ${name} has pending changesets outside --only. Re-run with --only ${widened.join(',')}`);
      }
      bumps.set(name, 'patch');
      changed = true;
    }
  }
  const releases = [...bumps.entries()].map(([name, type]) => {
    const oldVersion = byName.get(name)?.packageJson.version ?? packages.get(name)?.manifest.version;
    return {
      name,
      type,
      oldVersion,
      newVersion: bumpSemver(oldVersion, type),
      changesets: changesetIds.get(name) ?? [],
    };
  });
  return { changesets: selected, releases, preState: fullPlan.preState };
}

/** Plan all explicit and dependent releases before writing anything. */
export async function planRelease(root = repoRoot, { date = releaseDate(), sameDay = false, only = [] } = {}) {
  validateReleaseDate(date);
  const workspace = await getPackages(root);
  const packages = await workspacePackages(root);
  const config = await readConfig(root, workspace);
  const linkedGroups = Object.entries(LINKED_PACKAGES)
    .filter(([linked, app]) => packages.has(linked) && packages.has(app))
    .map(([linked, app]) => [app, linked]);
  config.fixed = [...config.fixed, ...linkedGroups];
  const fullPlan = await getReleasePlan(root, undefined, config);
  if (fullPlan.preState) throw new Error('Date releases do not support Changesets prerelease mode.');
  const scope = resolveOnlyTargets(only, packages);
  const plan = scope.size ? buildScopedPlan(fullPlan, scope, workspace, config, packages) : fullPlan;
  const desktopName = '@neurodesk/desktop';
  for (const release of plan.releases) {
    if (release.type === 'none') continue;
    const pkg = packages.get(release.name);
    const datedSite = pkg?.group === 'site/easter-eggs' && DATE_VERSION.test(pkg.manifest.version);
    if (!pkg || (pkg.group !== 'apps' && !Object.hasOwn(LINKED_PACKAGES, release.name) && release.name !== desktopName && !datedSite)) continue;
    const app = packages.get(LINKED_PACKAGES[release.name]);
    const series = app?.manifest.releaseSeries ?? pkg.manifest.releaseSeries;
    if (series !== undefined && !/^(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(series)) {
      throw new Error(`${release.name}: releaseSeries must be MAJOR.MINOR, got ${series}`);
    }
    release.newVersion = nextVersion(release.oldVersion, series === undefined ? release.type : 'patch', date);
    if (series !== undefined) release.newVersion = `${series}.${date}`;
    // GitHub suite artifacts are immutable, including explicit same-day desktop changes.
    if (release.name === desktopName && release.newVersion === release.oldVersion) {
      release.newVersion = nextVersion(release.oldVersion, 'minor', date);
    }
    if (release.newVersion === release.oldVersion && !sameDay) {
      throw new Error(`${release.name} is already at ${release.oldVersion}; release again tomorrow or pass --same-day to update this version`);
    }
  }
  const embeddedUpdates = [];
  for (const release of plan.releases) {
    const pkg = packages.get(release.name);
    if (release.type !== 'none' && pkg?.group === 'apps') {
      embeddedUpdates.push(...await embeddedVersionUpdates(pkg.id, release.newVersion, root));
    }
  }
  return { plan, workspace, config, packages, embeddedUpdates };
}

/** Apply the same plan shown by dry-run, including dependency ranges. */
export async function applyRelease({ plan, workspace, config, packages, embeddedUpdates }) {
  const written = await applyReleasePlan(plan, workspace, config, undefined, repoRoot);
  for (const { path, text } of embeddedUpdates) {
    await writeFile(path, text);
    written.push(path);
  }
  for (const release of plan.releases) {
    if (release.type === 'none') continue;
    const pkg = packages.get(release.name);
    if (release.newVersion === release.oldVersion) {
      const path = join(pkg.directory, 'CHANGELOG.md');
      const text = await readFile(path, 'utf8');
      const merged = mergeSameVersionSections(text, release.newVersion);
      if (merged !== text) await writeFile(path, merged);
    }
  }
  return written;
}

const CHANGE_TYPES = ['Major Changes', 'Minor Changes', 'Patch Changes'];

/** Merge the section Changesets prepends for a same-day release into the existing one. */
export function mergeSameVersionSections(text, version) {
  const heading = `## ${version}\n`;
  const first = text.indexOf(heading);
  const second = first === -1 ? -1 : text.indexOf(heading, first + heading.length);
  if (second === -1) return text;
  const next = text.indexOf('\n## ', second + heading.length);
  const end = next === -1 ? text.length : next + 1;
  const groups = new Map();
  for (const body of [text.slice(first + heading.length, second), text.slice(second + heading.length, end)]) {
    const parts = body.split(/^### (.+)\n/m);
    for (let index = 1; index < parts.length; index += 2) {
      const entries = parts[index + 1].trim();
      if (entries) groups.set(parts[index], [...(groups.get(parts[index]) ?? []), entries]);
    }
  }
  const rank = (title) => (CHANGE_TYPES.includes(title) ? CHANGE_TYPES.indexOf(title) : CHANGE_TYPES.length);
  const sections = [...groups].sort(([a], [b]) => rank(a) - rank(b)).map(([title, entries]) => `### ${title}\n\n${entries.join('\n')}\n`);
  const rest = text.slice(end);
  const body = sections.length ? `\n${sections.join('\n')}` : '';
  return `${text.slice(0, first)}${heading}${body}${rest ? `\n${rest}` : ''}`;
}

export { EMBEDDED_VERSION_SITES } from './embedded-version-sites.mjs';

async function embeddedVersionUpdates(appId, version, root) {
  const updates = new Map();
  for (const site of EMBEDDED_VERSION_SITES[appId] ?? []) {
    const path = join(root, site.file);
    const text = updates.get(path) ?? await readFile(path, 'utf8');
    if (!site.pattern.test(text)) throw new Error(`${site.file}: version site not found for ${appId}`);
    const next = text.replace(site.pattern, site.replace.replace('{version}', version));
    if (next !== text) updates.set(path, next);
  }
  return [...updates].map(([path, text]) => ({ path, text }));
}

export async function syncEmbeddedVersions(appId, version, root = repoRoot) {
  const updates = await embeddedVersionUpdates(appId, version, root);
  for (const { path, text } of updates) await writeFile(path, text);
  return updates.map(({ path }) => path);
}

// JSX is left out: its text cannot be tokenized without a parser, and app versions live in
// config .js/.ts files.
const VERSION_SOURCE = /^(?:apps|packages|site)\/.+\.(?:[cm]?[jt]s|html)$/;
const NOT_VERSION_SOURCE = /\/(?:test|tests|e2e|validation|docs|vendor|public|node_modules)\/|\.(?:test|spec)\.[^/]+$/;
const DATE_VERSION_IN_TEXT = /(?<![@\w.])v?((\d+)\.(\d+)\.20\d{6})(?![\w.])/dg;
const VERSION_KEY = /version$/i;
const PACKAGE_KEY = /[@/]/;

/**
 * App version literals in tracked sources of date-versioned app, package and site workspaces
 * that no embedded version site rewrites: a `0.0.0` assigned to a key ending in `version`
 * (`version`, `VERSION`, `APP_VERSION`, `appVersion`), and any date version in a string (`v` prefix allowed) whose MAJOR.MINOR is
 * that of the enclosing package. Pins of other packages, `name@x.y.z` specifiers, values under a
 * package-name key (`"@scope/name": "…"`), comments and URLs pass. A date version in HTML
 * outside `<script>` is not checked, nor one whose MAJOR.MINOR is stale.
 */
export async function unsyncedVersionLiterals(root = repoRoot) {
  const files = await listGitFilesAsync(root, { paths: ['apps', 'packages', 'site'] });
  const seriesByDir = new Map();
  for (const file of files.filter((item) => /(?:^|\/)package\.json$/.test(item))) {
    const { version } = JSON.parse(await readFile(join(root, file), 'utf8').catch(() => '{}'));
    const series = DATE_VERSION.exec(version ?? '');
    seriesByDir.set(file.slice(0, -'/package.json'.length), series && `${series[1]}.${series[2]}`);
  }
  const seriesOf = (file) => {
    for (let dir = file; dir.includes('/');) {
      dir = dir.slice(0, dir.lastIndexOf('/'));
      // A nested package.json without a date version (easy-mp2rage's web/) defers to its owner.
      if (seriesByDir.get(dir)) return seriesByDir.get(dir);
    }
    return null;
  };
  const sites = Object.values(EMBEDDED_VERSION_SITES).flat();
  const unsynced = [];
  for (const file of files) {
    const series = seriesOf(file);
    if (!series || !VERSION_SOURCE.test(file) || NOT_VERSION_SOURCE.test(file)) continue;
    let text = await readFile(join(root, file), 'utf8').catch(() => '');
    if (file.endsWith('.html')) text = scriptsOnly(text);
    const synced = new Set();
    for (const site of sites.filter((item) => item.file === file)) {
      const match = site.pattern.exec(text);
      if (match) synced.add(match.index + match[1].length);
    }
    for (const { value, start, key } of stringLiterals(text)) {
      if (value.includes('://') || PACKAGE_KEY.test(key ?? '')) continue;
      const found = VERSION_KEY.test(key ?? '') && value === '0.0.0'
        ? [{ version: value, at: start }]
        : [...value.matchAll(DATE_VERSION_IN_TEXT)]
          .filter((match) => `${match[2]}.${match[3]}` === series)
          .map((match) => ({ version: match[1], at: start + match.indices[1][0] }));
      for (const { version, at } of found) {
        if (synced.has(at)) continue;
        const line = text.slice(0, at).split('\n').length;
        unsynced.push(`${file}:${line}: ${version}: read it from package.json (preferred; a dependency's version from that dependency's package.json), or register it in EMBEDDED_VERSION_SITES`);
      }
    }
  }
  return unsynced;
}

// The HTML with everything outside `<script>` elements blanked, keeping offsets and lines.
function scriptsOnly(html) {
  const blank = (text) => text.replace(/[^\n]/g, ' ');
  const lower = html.toLowerCase();
  let out = '';
  let last = 0;
  let cursor = 0;
  while (cursor < html.length) {
    const open = lower.indexOf('<script', cursor);
    if (open === -1) break;
    const afterName = lower[open + 7];
    if (afterName && !/[\s/>]/.test(afterName)) {
      cursor = open + 7;
      continue;
    }
    const openEnd = html.indexOf('>', open + 7);
    if (openEnd === -1) break;
    const bodyStart = openEnd + 1;
    let search = bodyStart;
    let closeStart = -1;
    let closeEnd = -1;
    while (search < html.length) {
      const candidate = lower.indexOf('</script', search);
      if (candidate === -1) break;
      const afterClose = lower[candidate + 8];
      if (!afterClose || /[\s>]/.test(afterClose)) {
        const gt = html.indexOf('>', candidate + 8);
        if (gt !== -1) {
          closeStart = candidate;
          closeEnd = gt + 1;
        }
        break;
      }
      search = candidate + 8;
    }
    if (closeStart === -1) break;
    out += blank(html.slice(last, bodyStart)) + html.slice(bodyStart, closeStart);
    last = closeStart;
    cursor = closeEnd;
  }
  return out + blank(html.slice(last));
}

/** Every embedded version string that disagrees with its app's package.json. */
export async function embeddedVersionMismatches(packages, root = repoRoot) {
  const mismatches = [];
  for (const [appId, sites] of Object.entries(EMBEDDED_VERSION_SITES)) {
    const pkg = [...packages.values()].find((item) => item.group === 'apps' && item.id === appId);
    if (!pkg) continue;
    for (const site of sites) {
      const text = await readFile(join(root, site.file), 'utf8').catch(() => null);
      if (text === null) continue;
      const match = site.pattern.exec(text);
      const found = match ? text.slice(match.index + match[1].length, match.index + match[0].length - match[2].length) : null;
      if (found !== pkg.manifest.version) mismatches.push(`${site.file}: ${found ?? 'missing'} ≠ ${appId} ${pkg.manifest.version}`);
    }
  }
  for (const [linked, appId] of Object.entries(LINKED_PACKAGES)) {
    const pkg = packages.get(linked);
    const app = [...packages.values()].find((item) => item.group === 'apps' && item.id === appId);
    if (pkg && app && pkg.manifest.version !== app.manifest.version) mismatches.push(`${linked} ${pkg.manifest.version} ≠ ${appId} ${app.manifest.version}`);
  }
  return mismatches;
}
