import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { findApp, loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import { COPYLEFT_LICENSE_IDS, NODE_ONLY_NPM_EXEMPTIONS, resolveAppLicenseFiles, stageAppLicenses } from '../scripts/lib/license-staging.mjs';

const execFileAsync = promisify(execFile);

const ALLOWED_SPDX_IDS = new Set([
  'MIT',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'AGPL-3.0-only',
  'AGPL-3.0-or-later',
  'GPL-3.0-only',
  'GPL-3.0-or-later',
  'LGPL-2.1-only',
  'LGPL-2.1-or-later',
  'LGPL-3.0-only',
  'LGPL-3.0-or-later',
  'MPL-2.0',
  'Artistic-2.0',
  'BSL-1.0',
  'ISC',
  'CC0-1.0',
  'CC-BY-4.0',
]);

// Custom non-SPDX identifiers allowed in registry/apps.yml (their npm package.json must use SEE LICENSE IN LICENSE).
const ALLOWED_CUSTOM_REGISTRY_LICENSES = new Set(['JHU-Non-Profit-Research']);

// Intentional app-vs-package license splits. Every entry asserts exact declarations on both
// sides so stale exceptions and undocumented splits fail immediately.
const DOCUMENTED_APP_PACKAGE_SPLITS = Object.freeze({
  dwi2trx: {
    app: 'BSD-2-Clause AND BSD-3-Clause',
    pkg: 'BSD-2-Clause',
  },
  fastprep: {
    app: 'GPL-3.0-or-later',
    pkg: 'Apache-2.0',
  },
  'lightsheet-atlas': {
    app: 'Apache-2.0 AND BSD-3-Clause',
    pkg: 'Apache-2.0',
  },
  limbstack: {
    app: 'Apache-2.0 AND BSD-3-Clause AND GPL-3.0-or-later AND MPL-2.0 AND MIT',
    pkg: 'MIT',
  },
  phantomkit: {
    app: 'Apache-2.0 AND BSD-3-Clause AND MPL-2.0',
    pkg: 'Apache-2.0',
  },
  qsmbly: {
    app: 'MIT',
    pkg: 'GPL-3.0-only',
  },
  samsrf: {
    app: 'BSD-3-Clause',
    pkg: 'SEE LICENSE IN LICENSE',
  },
  sdc: {
    app: 'GPL-3.0-or-later',
    pkg: 'GPL-3.0-or-later AND Apache-2.0 AND BSD-3-Clause',
  },
  spinalcordtoolbox: {
    app: 'MIT AND LGPL-3.0-only',
    pkg: 'MIT',
  },
});

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

async function walkFiles(directory, base = directory, result = []) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(full, base, result);
    } else if (entry.isFile()) {
      result.push(relative(base, full).split(sep).join('/'));
    }
  }
  return result.sort();
}

/**
 * Recursive-descent SPDX expression parser (`ID`, `AND`, `OR`, parentheses).
 * Returns the flat list of leaf identifiers, or throws on invalid syntax/unknown ID.
 */
function parseSpdxExpression(expression, { allowCustom = false } = {}) {
  const tokens = expression.match(/\(|\)|[A-Za-z0-9.-]+/g) ?? [];
  assert.equal(
    tokens.join(' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')'),
    expression.trim().replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')'),
    `invalid characters in SPDX expression: '${expression}'`,
  );
  let index = 0;
  const ids = [];

  function parseOr() {
    parseAnd();
    while (tokens[index] === 'OR') {
      index += 1;
      parseAnd();
    }
  }
  function parseAnd() {
    parseAtom();
    while (tokens[index] === 'AND') {
      index += 1;
      parseAtom();
    }
  }
  function parseAtom() {
    const token = tokens[index];
    assert.ok(token, `unexpected end of SPDX expression: '${expression}'`);
    if (token === '(') {
      index += 1;
      parseOr();
      assert.equal(tokens[index], ')', `unclosed '(' in SPDX expression: '${expression}'`);
      index += 1;
      return;
    }
    assert.ok(token !== 'AND' && token !== 'OR' && token !== ')', `unexpected token '${token}' in '${expression}'`);
    const valid = ALLOWED_SPDX_IDS.has(token) || (allowCustom && ALLOWED_CUSTOM_REGISTRY_LICENSES.has(token));
    assert.ok(valid, `unknown or unallowlisted license identifier '${token}' in '${expression}'`);
    ids.push(token);
    index += 1;
  }

  parseOr();
  assert.equal(index, tokens.length, `trailing tokens in SPDX expression: '${expression}'`);
  return ids;
}

function parseSeeLicenseIn(value) {
  const match = /^SEE LICENSE IN ([A-Za-z0-9._/-]+)$/.exec(value ?? '');
  return match ? match[1] : null;
}

function normalizeText(text) {
  return text.replace(/\s+/g, ' ').trim();
}

// Verify substantial license body clauses, not merely a header line.
function textMatchesLicenseId(normalizedText, id) {
  switch (id) {
    case 'MIT':
      return /Permission is hereby granted, free of charge/i.test(normalizedText)
        && /THE SOFTWARE IS PROVIDED "AS IS"/i.test(normalizedText);
    case 'Apache-2.0':
      return /Apache License/i.test(normalizedText)
        && /Version 2\.0/i.test(normalizedText)
        && /TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION/i.test(normalizedText);
    case 'BSD-2-Clause':
      return /Redistribution and use in source and binary forms/i.test(normalizedText)
        && /Redistributions in binary form must reproduce/i.test(normalizedText)
        && !/Neither the name of/i.test(normalizedText);
    case 'BSD-3-Clause':
      return /Redistribution and use in source and binary forms/i.test(normalizedText)
        && /Neither the name of/i.test(normalizedText);
    case 'AGPL-3.0-only':
    case 'AGPL-3.0-or-later':
      return /GNU AFFERO GENERAL PUBLIC LICENSE/i.test(normalizedText)
        && /Version 3, 19 November 2007/i.test(normalizedText)
        && /TERMS AND CONDITIONS/i.test(normalizedText);
    case 'GPL-3.0-only':
    case 'GPL-3.0-or-later':
      return /GNU GENERAL PUBLIC LICENSE/i.test(normalizedText)
        && /Version 3, 29 June 2007/i.test(normalizedText)
        && /TERMS AND CONDITIONS/i.test(normalizedText);
    case 'LGPL-2.1-only':
    case 'LGPL-2.1-or-later':
      return /GNU LESSER GENERAL PUBLIC LICENSE/i.test(normalizedText)
        && /Version 2\.1, February 1999/i.test(normalizedText)
        && /TERMS AND CONDITIONS FOR COPYING, DISTRIBUTION AND MODIFICATION/i.test(normalizedText);
    case 'LGPL-3.0-only':
    case 'LGPL-3.0-or-later':
      return /GNU LESSER GENERAL PUBLIC LICENSE/i.test(normalizedText)
        && /Version 3, 29 June 2007/i.test(normalizedText)
        && /Additional Permissions/i.test(normalizedText);
    case 'MPL-2.0':
      return /Mozilla Public License Version 2\.0/i.test(normalizedText)
        && /Covered Software/i.test(normalizedText);
    case 'Artistic-2.0':
      return /Artistic License 2\.0/i.test(normalizedText)
        && /Standard Version/i.test(normalizedText);
    case 'JHU-Non-Profit-Research':
      return /JHU Non-Profit Research Software License Agreement/i.test(normalizedText)
        && /Johns Hopkins University/i.test(normalizedText)
        && /non-commercial, non-profit purposes/i.test(normalizedText);
    default:
      return false;
  }
}

function parseInventoryTable(markdown, heading) {
  const headingIndex = markdown.indexOf(heading);
  assert.ok(headingIndex >= 0, `LICENSES.md is missing heading '${heading}'`);
  const afterHeading = markdown.slice(headingIndex + heading.length);
  const nextHeading = afterHeading.search(/\n##+\s/);
  const section = nextHeading >= 0 ? afterHeading.slice(0, nextHeading) : afterHeading;
  const rows = new Map();
  for (const line of section.split('\n')) {
    const match = /^\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*(.+?)\s*\|$/.exec(line.trim());
    if (!match) continue;
    assert.ok(!rows.has(match[1]), `duplicate LICENSES.md table row for ${match[1]}`);
    const paths = [...match[3].matchAll(/`([^`]+)`/g)].map((item) => item[1]);
    rows.set(match[1], { license: match[2], paths });
  }
  return rows;
}

async function listWorkspacePackages() {
  const entries = await readdir(join(repoRoot, 'packages'), { withFileTypes: true });
  const result = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const pkgDir = join(repoRoot, 'packages', entry.name);
    const pkgJsonPath = join(pkgDir, 'package.json');
    if (!(await exists(pkgJsonPath))) continue;
    const pkg = JSON.parse(await readFile(pkgJsonPath, 'utf8'));
    result.push({ id: entry.name, dir: pkgDir, pkg });
  }
  return result.sort((left, right) => left.id.localeCompare(right.id));
}

test('every app in registry/apps.yml has a valid license matching apps/<id>/package.json', async () => {
  const registry = await loadAppsRegistry();
  for (const app of registry.apps) {
    const ids = parseSpdxExpression(app.license, { allowCustom: true });
    const appDir = join(repoRoot, 'apps', app.id);
    const appPkg = JSON.parse(await readFile(join(appDir, 'package.json'), 'utf8'));
    assert.ok(appPkg.license, `apps/${app.id}/package.json is missing a license field`);

    if (ALLOWED_CUSTOM_REGISTRY_LICENSES.has(app.license)) {
      const refFile = parseSeeLicenseIn(appPkg.license);
      assert.equal(refFile, 'LICENSE', `apps/${app.id}/package.json must use 'SEE LICENSE IN LICENSE' for custom license '${app.license}'`);
      assert.ok(await exists(join(appDir, refFile)), `apps/${app.id}/${refFile} must exist`);
    } else {
      assert.equal(
        appPkg.license,
        app.license,
        `apps/${app.id}/package.json license ('${appPkg.license}') must match registry/apps.yml ('${app.license}')`,
      );
    }
    assert.ok(ids.length >= 1);
  }
});

test('every workspace package declares a valid license and ships NOTICE when present', async () => {
  const packages = await listWorkspacePackages();
  assert.ok(packages.length > 0);
  for (const { id, dir, pkg } of packages) {
    assert.ok(pkg.license, `packages/${id}/package.json is missing a license field`);
    const refFile = parseSeeLicenseIn(pkg.license);
    if (refFile) {
      assert.ok(await exists(join(dir, refFile)), `packages/${id}/${refFile} referenced by package.json does not exist`);
    } else {
      parseSpdxExpression(pkg.license);
    }

    if (pkg.license !== 'MIT') {
      assert.ok(await exists(join(dir, 'LICENSE')), `non-MIT package packages/${id} must have a LICENSE file`);
    }

    // npm packs LICENSE automatically regardless of files[], but does NOT auto-pack NOTICE.
    if (Array.isArray(pkg.files) && await exists(join(dir, 'NOTICE'))) {
      assert.ok(
        pkg.files.includes('NOTICE'),
        `packages/${id}/package.json has a files[] array and a NOTICE on disk, so files[] must include 'NOTICE'`,
      );
    }
  }
});

test('paired apps/<id> and packages/<id> licenses agree except for exact documented splits', async () => {
  const registry = await loadAppsRegistry();
  const packages = new Map((await listWorkspacePackages()).map((entry) => [entry.id, entry.pkg]));
  const observedSplits = new Set();

  for (const app of registry.apps) {
    const pkg = packages.get(app.id);
    if (!pkg) continue;
    const expected = DOCUMENTED_APP_PACKAGE_SPLITS[app.id];
    if (expected) {
      observedSplits.add(app.id);
      assert.equal(app.license, expected.app, `${app.id}: documented split expects app license '${expected.app}'`);
      assert.equal(pkg.license, expected.pkg, `${app.id}: documented split expects package license '${expected.pkg}'`);
      assert.notEqual(app.license, pkg.license, `${app.id}: entry in DOCUMENTED_APP_PACKAGE_SPLITS is stale (licenses match)`);
      continue;
    }
    if (ALLOWED_CUSTOM_REGISTRY_LICENSES.has(app.license)) {
      assert.equal(
        pkg.license,
        'SEE LICENSE IN LICENSE',
        `packages/${app.id}/package.json must use 'SEE LICENSE IN LICENSE' for custom license '${app.license}'`,
      );
      assert.deepEqual(
        await readFile(join(repoRoot, 'packages', app.id, 'LICENSE')),
        await readFile(join(repoRoot, 'apps', app.id, 'LICENSE')),
        `packages/${app.id}/LICENSE must match apps/${app.id}/LICENSE`,
      );
      continue;
    }
    assert.equal(
      pkg.license,
      app.license,
      `packages/${app.id} license ('${pkg.license}') differs from apps/${app.id} ('${app.license}'); align them or document the split`,
    );
  }

  assert.deepEqual(
    [...observedSplits].sort(),
    Object.keys(DOCUMENTED_APP_PACKAGE_SPLITS).sort(),
    'DOCUMENTED_APP_PACKAGE_SPLITS contains a stale or missing app id',
  );
});

test('every app resolves to valid license text, full copyleft terms, and corresponding-source pointers', async () => {
  const registry = await loadAppsRegistry();
  for (const app of registry.apps) {
    const ids = parseSpdxExpression(app.license, { allowCustom: true });
    const staged = await resolveAppLicenseFiles({ repoRoot, app });
    const rootLicense = staged.find((entry) => entry.dest === 'LICENSE');
    assert.ok(rootLicense?.source, `${app.id} must resolve to a root LICENSE file`);

    const allTexts = new Map();
    for (const entry of staged) {
      const raw = entry.source ? await readFile(entry.source, 'utf8') : entry.content;
      allTexts.set(entry.dest, normalizeText(raw));
    }
    const rootText = allTexts.get('LICENSE');

    // Root LICENSE must match at least one declared operand.
    assert.ok(
      ids.some((id) => textMatchesLicenseId(rootText, id)),
      `${app.id} (${app.license}): root LICENSE (${rootLicense.source}) does not match any declared operand`,
    );

    // Every copyleft operand declared on the app must have its full license text staged,
    // plus a version-pinned CORRESPONDING-SOURCE.txt file.
    const copyleftOperands = ids.filter((operand) => COPYLEFT_LICENSE_IDS.has(operand));
    const combinedTexts = [...allTexts.values()];
    for (const id of copyleftOperands) {
      assert.ok(
        combinedTexts.some((text) => textMatchesLicenseId(text, id)),
        `${app.id} (${app.license}): staged files are missing full license text for copyleft operand '${id}'`,
      );
    }
    if (copyleftOperands.length > 0) {
      const sourcePointer = staged.find((entry) => entry.dest === 'CORRESPONDING-SOURCE.txt');
      assert.ok(sourcePointer?.content, `${app.id} (${app.license}): copyleft app must stage CORRESPONDING-SOURCE.txt`);
      const appPkg = JSON.parse(await readFile(join(repoRoot, 'apps', app.id, 'package.json'), 'utf8'));
      assert.match(sourcePointer.content, new RegExp(`Package version: ${appPkg.version.replaceAll('.', '\\.')}`));
      assert.match(
        sourcePointer.content,
        new RegExp(`App source tree: https://github\\.com/neurodesk/webapps/tree/[0-9a-f]{40}/apps/${app.id}`),
        `${app.id}: CORRESPONDING-SOURCE.txt must point to an immutable 40-hex commit SHA URL`,
      );
    }
  }
});

test('every non-MIT workspace dependency and bundled runtime npm dependency is staged for every app', async () => {
  const registry = await loadAppsRegistry();
  const workspaceByName = new Map((await listWorkspacePackages()).map((entry) => [entry.pkg.name, entry]));

  for (const app of registry.apps) {
    const appPkg = JSON.parse(await readFile(join(repoRoot, 'apps', app.id, 'package.json'), 'utf8'));
    const staged = await resolveAppLicenseFiles({ repoRoot, app });
    const stagedDests = new Set(staged.map((entry) => entry.dest));

    // Check transitive non-MIT workspace dependencies and transitive external runtime npm
    // dependencies independently of the resolver.
    const visited = new Set();
    const queue = Object.keys(appPkg.dependencies ?? {});
    const transitiveExternalDeps = new Set();
    while (queue.length > 0) {
      const name = queue.shift();
      if (visited.has(name)) continue;
      const ws = workspaceByName.get(name);
      if (!ws) continue;
      visited.add(name);
      if (app.id === 'qsmbly' && ws.id === 'qsmbly') continue;
      for (const next of Object.keys(ws.pkg.dependencies ?? {})) {
        if (workspaceByName.has(next)) {
          if (!visited.has(next)) queue.push(next);
        } else if (!Object.hasOwn(NODE_ONLY_NPM_EXEMPTIONS, next)) {
          transitiveExternalDeps.add(next);
        }
      }
      if (ws.pkg.license === 'MIT') continue;
      if (ws.id === app.id && app.id !== 'fastprep') {
        assert.ok(stagedDests.has('LICENSE'), `${app.id}: paired package LICENSE missing`);
        if (await exists(join(ws.dir, 'NOTICE'))) {
          assert.ok(
            stagedDests.has('NOTICE') || stagedDests.has(`licenses/${ws.id}-package/NOTICE`),
            `${app.id}: paired package NOTICE missing`,
          );
        }
        continue;
      }
      const subdir = ws.id === app.id ? `${ws.id}-package` : ws.id;
      assert.ok(
        stagedDests.has(`licenses/${subdir}/LICENSE`),
        `${app.id}: missing LICENSE for non-MIT workspace dependency ${name} (expected licenses/${subdir}/LICENSE)`,
      );
      if (await exists(join(ws.dir, 'NOTICE'))) {
        assert.ok(
          stagedDests.has(`licenses/${subdir}/NOTICE`),
          `${app.id}: missing NOTICE for non-MIT workspace dependency ${name} (expected licenses/${subdir}/NOTICE)`,
        );
      }
    }

    for (const depName of transitiveExternalDeps) {
      const subdir = depName.replace(/^@/, '').replaceAll('/', '-');
      const hasLicenseForDep = [...stagedDests].some((dest) => dest.startsWith(`licenses/${subdir}/`));
      assert.ok(
        hasLicenseForDep,
        `${app.id}: missing license for transitive external npm dependency ${depName} (expected under licenses/${subdir}/)`,
      );
    }

    // Check key bundled external runtime npm dependencies.
    const deps = appPkg.dependencies ?? {};
    if (deps['@duckdb/duckdb-wasm']) {
      const license = staged.find(({ dest }) => dest === 'licenses/duckdb-duckdb-wasm/LICENSE');
      assert.ok(license, `${app.id}: missing @duckdb/duckdb-wasm LICENSE`);
      const text = normalizeText(license.source ? await readFile(license.source, 'utf8') : license.content);
      assert.match(text, /Stichting DuckDB Foundation/);
      assert.ok(textMatchesLicenseId(text, 'MIT'));
    }
    if (deps['@niivue/niivue']) {
      assert.ok(stagedDests.has('licenses/niivue-niivue/LICENSE'), `${app.id}: missing @niivue/niivue LICENSE`);
    }
    if (deps['@niivue/meica']) {
      assert.ok(stagedDests.has('licenses/niivue-meica/LICENSE'), `${app.id}: missing @niivue/meica LICENSE`);
      assert.ok(stagedDests.has('licenses/niivue-meica/NOTICE'), `${app.id}: missing @niivue/meica NOTICE`);
    }
    if (deps['@niivue/niimath']) {
      assert.ok(stagedDests.has('licenses/niivue-niimath/LICENSE'), `${app.id}: missing @niivue/niimath LICENSE`);
    }
    if (deps['onnxruntime-web']) {
      assert.ok(stagedDests.has('licenses/onnxruntime-web/LICENSE'), `${app.id}: missing onnxruntime-web LICENSE`);
    }
    if (deps['@brainchop/core']) {
      assert.ok(stagedDests.has('licenses/brainchop-core/LICENSE'), `${app.id}: missing @brainchop/core LICENSE`);
    }
    const scriptsText = JSON.stringify(appPkg.scripts ?? {});
    if (scriptsText.includes('vendor-runtime-support') || deps['@neurodesk/runtime-support']) {
      assert.ok(stagedDests.has('licenses/niivue-dcm2niix/LICENSE'), `${app.id}: missing @niivue/dcm2niix LICENSE`);
      assert.ok(stagedDests.has('licenses/niivue-dcm2niix/NOTICES'), `${app.id}: missing @niivue/dcm2niix NOTICES`);
    }
    if ((app.app_scoped_runtime_families ?? []).some((family) => family.startsWith('ort-web'))) {
      assert.ok(stagedDests.has('licenses/onnxruntime-web/LICENSE'), `${app.id}: missing ort-web onnxruntime-web LICENSE`);
    }
  }
});

test('LICENSES.md accurately inventories every non-MIT app, workspace package, and cited file path', async () => {
  const registry = await loadAppsRegistry();
  const packages = await listWorkspacePackages();
  const licensesMd = await readFile(join(repoRoot, 'LICENSES.md'), 'utf8');

  // Opening paragraph must not falsely describe non-commercial overrides (like OpenADS) as open-source.
  const opening = licensesMd.split('\n\n')[1] ?? '';
  assert.doesNotMatch(
    opening,
    /remain under their respective open-source licenses/i,
    'LICENSES.md opening must not describe all overrides as open-source (OpenADS is non-commercial)',
  );

  const appRows = parseInventoryTable(licensesMd, '### Non-MIT applications');
  const expectedApps = new Map(
    registry.apps.filter((app) => app.license !== 'MIT').map((app) => [`apps/${app.id}`, app.license]),
  );
  assert.deepEqual([...appRows.keys()].sort(), [...expectedApps.keys()].sort(), 'LICENSES.md Non-MIT applications table mismatch');
  for (const [dir, license] of expectedApps) {
    const row = appRows.get(dir);
    assert.equal(row.license, license, `LICENSES.md app license drift for ${dir}`);
    assert.ok(row.paths.length >= 1, `LICENSES.md row for ${dir} must cite at least one license file`);
    for (const relPath of row.paths) {
      assert.ok(await exists(join(repoRoot, relPath)), `LICENSES.md cites missing file '${relPath}' for ${dir}`);
    }
  }

  const pkgRows = parseInventoryTable(licensesMd, '### Non-MIT workspace packages');
  const expectedPkgs = new Map(
    packages.filter(({ pkg }) => pkg.license !== 'MIT').map(({ id, pkg }) => [`packages/${id}`, pkg.license]),
  );
  assert.deepEqual([...pkgRows.keys()].sort(), [...expectedPkgs.keys()].sort(), 'LICENSES.md Non-MIT workspace packages table mismatch');
  for (const [dir, license] of expectedPkgs) {
    const row = pkgRows.get(dir);
    assert.equal(row.license, license, `LICENSES.md package license drift for ${dir}`);
    assert.ok(row.paths.length >= 1, `LICENSES.md row for ${dir} must cite at least one license file`);
    for (const relPath of row.paths) {
      assert.ok(await exists(join(repoRoot, relPath)), `LICENSES.md cites missing file '${relPath}' for ${dir}`);
    }
  }

  // Every documented split must mention both sides explicitly with closing backticks.
  for (const id of Object.keys(DOCUMENTED_APP_PACKAGE_SPLITS)) {
    assert.ok(licensesMd.includes(`\`apps/${id}\``), `LICENSES.md must mention \`apps/${id}\``);
    assert.ok(licensesMd.includes(`\`packages/${id}\``), `LICENSES.md must mention \`packages/${id}\``);
  }
});

test('stageAppLicenses stages exact file trees and bytes for representative apps', async (t) => {
  const registry = await loadAppsRegistry();
  const tempRoot = await mkdtemp(join(tmpdir(), 'neurodesk-license-stage-'));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const componentsLicenses = {
    'licenses/fflate/LICENSE': 'packages/components/node_modules/fflate/LICENSE',
    'licenses/geotiff/LICENSE': 'packages/components/node_modules/geotiff/LICENSE',
    'licenses/zarrita/LICENSE': 'packages/components/node_modules/zarrita/LICENSE',
    'licenses/zod/LICENSE': 'packages/components/node_modules/zod/LICENSE',
  };
  const runtimeSupportLicenses = {
    'licenses/brainchop-core/LICENSE': 'packages/runtime-support/node_modules/@brainchop/core/LICENSE',
    'licenses/brainchop-core/THIRD_PARTY_NOTICES.md': 'packages/runtime-support/node_modules/@brainchop/core/THIRD_PARTY_NOTICES.md',
    'licenses/niivue-dcm2niix/LICENSE': 'packages/runtime-support/node_modules/@niivue/dcm2niix/LICENSE',
    'licenses/niivue-dcm2niix/NOTICES': 'packages/runtime-support/node_modules/@niivue/dcm2niix/NOTICES',
  };

  const cases = [
    {
      id: 'easy-mp2rage',
      expectedFiles: {
        LICENSE: 'apps/easy-mp2rage/LICENSE',
        NOTICE: 'packages/easy-mp2rage/NOTICE',
        ...componentsLicenses,
        'licenses/niivue-dcm2niix/LICENSE': 'packages/runtime-support/node_modules/@niivue/dcm2niix/LICENSE',
        'licenses/niivue-dcm2niix/NOTICES': 'packages/runtime-support/node_modules/@niivue/dcm2niix/NOTICES',
      },
      generated: ['CORRESPONDING-SOURCE.txt'],
    },
    {
      id: 'me-ica',
      expectedFiles: {
        LICENSE: 'apps/me-ica/LICENSE',
        NOTICE: 'apps/me-ica/NOTICE',
        ...componentsLicenses,
        ...runtimeSupportLicenses,
        'licenses/niivue-meica/LICENSE': 'apps/me-ica/node_modules/@niivue/meica/LICENSE',
        'licenses/niivue-meica/NOTICE': 'apps/me-ica/node_modules/@niivue/meica/NOTICE',
        'licenses/niivue-niimath/LICENSE': 'apps/me-ica/node_modules/@niivue/niimath/LICENSE',
        'licenses/niivue-niivue/LICENSE': 'apps/me-ica/node_modules/@niivue/niivue/LICENSE',
        'licenses/niivue-niivue/LICENSE.fsleyes-plugin-mrs': 'apps/me-ica/node_modules/@niivue/niivue/LICENSE.fsleyes-plugin-mrs',
        'licenses/pipeline-drivers/LICENSE': 'packages/pipeline-drivers/LICENSE',
      },
      generated: ['CORRESPONDING-SOURCE.txt', 'licenses/freebrowse/LICENSE'],
    },
    {
      id: 'spinalcordtoolbox',
      expectedFiles: {
        LICENSE: 'apps/spinalcordtoolbox/LICENSE',
        NOTICE: 'apps/spinalcordtoolbox/NOTICE',
        ...componentsLicenses,
        'licenses/niivue-dcm2niix/LICENSE': 'packages/runtime-support/node_modules/@niivue/dcm2niix/LICENSE',
        'licenses/niivue-dcm2niix/NOTICES': 'packages/runtime-support/node_modules/@niivue/dcm2niix/NOTICES',
        'licenses/onnxruntime-web/LICENSE': 'exes/node-cli/licenses/onnxruntime-LICENSE',
        'licenses/spinalcordtoolbox-package/NOTICE': 'packages/spinalcordtoolbox/NOTICE',
        'licenses/sct/LICENSE': 'apps/spinalcordtoolbox/vendor/sct/LICENSE',
        'licenses/sct/GPL-3.0-LICENSE': 'apps/spinalcordtoolbox/vendor/sct/GPL-3.0-LICENSE',
      },
      generated: ['CORRESPONDING-SOURCE.txt'],
    },
    {
      id: 'niimath',
      expectedFiles: {
        LICENSE: 'apps/niimath/LICENSE',
        NOTICE: 'packages/niimath/NOTICE',
        ...componentsLicenses,
        ...runtimeSupportLicenses,
        'licenses/niimath-package/LICENSE': 'packages/niimath/LICENSE',
        'licenses/niivue-niimath/LICENSE': 'apps/niimath/node_modules/@niivue/niimath/LICENSE',
        'licenses/niivue-niimath/LICENSE.GPL-2.0.txt': 'apps/niimath/node_modules/@niivue/niimath/LICENSE.GPL-2.0.txt',
        'licenses/niivue-niivue-1.0.0-rc.300/LICENSE': 'packages/runtime-support/node_modules/@niivue/niivue/LICENSE',
        'licenses/niivue-niivue-1.0.0-rc.300/LICENSE.fsleyes-plugin-mrs': 'packages/runtime-support/node_modules/@niivue/niivue/LICENSE.fsleyes-plugin-mrs',
      },
      generated: ['licenses/freebrowse/LICENSE', 'licenses/niivue-niivue/LICENSE'],
    },
    {
      id: 'qsmbly',
      expectedFiles: {
        LICENSE: 'apps/qsmbly/LICENSE',
        'THIRD_PARTY_NOTICES.md': 'apps/qsmbly/THIRD_PARTY_NOTICES.md',
        ...componentsLicenses,
        'licenses/niivue-dcm2niix/LICENSE': 'packages/runtime-support/node_modules/@niivue/dcm2niix/LICENSE',
        'licenses/niivue-dcm2niix/NOTICES': 'packages/runtime-support/node_modules/@niivue/dcm2niix/NOTICES',
      },
    },
    {
      id: 'zarro',
      expectedFiles: {
        LICENSE: 'apps/zarro/LICENSE',
        ...componentsLicenses,
        'licenses/niivue-niivue/LICENSE': 'apps/zarro/node_modules/@niivue/niivue/LICENSE',
        'licenses/niivue-niivue/LICENSE.fsleyes-plugin-mrs': 'apps/zarro/node_modules/@niivue/niivue/LICENSE.fsleyes-plugin-mrs',
        'licenses/zarrita/LICENSE': 'apps/zarro/node_modules/zarrita/LICENSE',
      },
      generated: ['licenses/niivue-nv-ext-em/LICENSE', 'licenses/niivue-nv-ext-tile/LICENSE'],
    },
    {
      id: 'disconnectome',
      expectedFiles: {
        LICENSE: 'apps/disconnectome/LICENSE',
        NOTICE: 'apps/disconnectome/NOTICE',
        ...componentsLicenses,
        ...runtimeSupportLicenses,
        'licenses/nii2tvx/LICENSE': 'packages/nii2tvx/LICENSE',
        'licenses/nii2tvx/NOTICE': 'packages/nii2tvx/NOTICE',
        'licenses/niivue-niivue/LICENSE': 'apps/disconnectome/node_modules/@niivue/niivue/LICENSE',
        'licenses/niivue-niivue/LICENSE.fsleyes-plugin-mrs': 'apps/disconnectome/node_modules/@niivue/niivue/LICENSE.fsleyes-plugin-mrs',
      },
      generated: ['licenses/freebrowse/LICENSE'],
    },
    {
      id: 'openads',
      expectedFiles: {
        LICENSE: 'apps/openads/LICENSE',
        NOTICE: 'apps/openads/NOTICE',
        ...componentsLicenses,
        ...runtimeSupportLicenses,
        'licenses/niivue-niivue/LICENSE': 'apps/openads/node_modules/@niivue/niivue/LICENSE',
        'licenses/niivue-niivue/LICENSE.fsleyes-plugin-mrs': 'apps/openads/node_modules/@niivue/niivue/LICENSE.fsleyes-plugin-mrs',
        'licenses/onnxruntime-web/LICENSE': 'exes/node-cli/licenses/onnxruntime-LICENSE',
        'licenses/registration/LICENSE': 'packages/registration/LICENSE',
        'licenses/registration/NOTICE': 'packages/registration/NOTICE',
        'licenses/synthstrip/LICENSE': 'packages/synthstrip/LICENSE',
        'licenses/synthstrip/NOTICE': 'packages/synthstrip/NOTICE',
      },
      generated: ['licenses/freebrowse/LICENSE'],
    },
  ];

  for (const { id, expectedFiles, generated = [] } of cases) {
    const distDir = join(tempRoot, id);
    const app = findApp(registry, id);
    await stageAppLicenses({ repoRoot, app, distDir });
    // Overwrite LICENSE to prove a second staging run refreshes stale cached outputs.
    await writeFile(join(distDir, 'LICENSE'), 'STALE CACHE LICENSE\n');
    await stageAppLicenses({ repoRoot, app, distDir });

    const actualTree = await walkFiles(distDir);
    const expectedTree = [...Object.keys(expectedFiles), ...generated].sort();
    assert.deepEqual(actualTree, expectedTree, `${id}: exact staged file tree mismatch`);

    for (const [dest, expectedSource] of Object.entries(expectedFiles)) {
      const stagedPath = join(distDir, dest);
      assert.ok((await stat(stagedPath)).isFile(), `${id}: expected file '${dest}'`);
      assert.deepEqual(
        await readFile(stagedPath),
        await readFile(join(repoRoot, expectedSource)),
        `${id}: staged '${dest}' must match ${expectedSource}`,
      );
    }
    for (const genFile of generated) {
      const text = await readFile(join(distDir, genFile), 'utf8');
      assert.ok(text.length > 0, `${id}: generated file '${genFile}' must be non-empty`);
    }
  }

  // Spot-check fastprep's pinned LGPL module commit, rebuild command, and Apache/MIT dependency notices.
  const fastprepDir = join(tempRoot, 'fastprep');
  await stageAppLicenses({ repoRoot, app: findApp(registry, 'fastprep'), distDir: fastprepDir });
  const fastprepSource = await readFile(join(fastprepDir, 'CORRESPONDING-SOURCE.txt'), 'utf8');
  assert.match(fastprepSource, /@niivue\/meica@0\.1\.20261021/);
  assert.match(fastprepSource, /https:\/\/github\.com\/niivue\/meica-rs\/tree\/2dbdcbd6011e75c059722101ae1bbc83e5211014/);
  assert.match(fastprepSource, /cd js && npm run build/);
  assert.match(fastprepSource, /meica\/single\/meica_wasm\.js/);
  assert.deepEqual(
    await readFile(join(fastprepDir, 'licenses/niivue-meica/NOTICE')),
    await readFile(join(repoRoot, 'apps/fastprep/node_modules/@niivue/meica/NOTICE')),
  );
  assert.deepEqual(
    await readFile(join(fastprepDir, 'licenses/onnxruntime-web/LICENSE')),
    await readFile(join(repoRoot, 'exes/node-cli/licenses/onnxruntime-LICENSE')),
  );

  // Spot-check me-ica's pinned commit and runtime asset path.
  const meicaSource = await readFile(join(tempRoot, 'me-ica', 'CORRESPONDING-SOURCE.txt'), 'utf8');
  assert.match(meicaSource, /@niivue\/meica@0\.1\.20261021/);
  assert.match(meicaSource, /https:\/\/github\.com\/niivue\/meica-rs\/tree\/2dbdcbd6011e75c059722101ae1bbc83e5211014/);
  assert.match(meicaSource, /meica-wasm\/single\/meica_wasm\.js/);

  // Spot-check dicompare stages upstream MPL-2.0 for Pyodide 0.27.0 (not npm's mislabeled Apache-2.0).
  const dicompareDir = join(tempRoot, 'dicompare');
  await stageAppLicenses({ repoRoot, app: findApp(registry, 'dicompare'), distDir: dicompareDir });
  const pyodideLicense = normalizeText(await readFile(join(dicompareDir, 'licenses/pyodide/LICENSE'), 'utf8'));
  assert.ok(textMatchesLicenseId(pyodideLicense, 'MPL-2.0'), 'dicompare must stage MPL-2.0 for Pyodide 0.27.0');

  // Spot-check transitive fast-png staging for dental apps that do not declare fast-png directly.
  for (const dentalId of ['cbct-ios-fuse', 'ceph-ai', 'dental-segmentator']) {
    const dentalDir = join(tempRoot, dentalId);
    await stageAppLicenses({ repoRoot, app: findApp(registry, dentalId), distDir: dentalDir });
    assert.deepEqual(
      await readFile(join(dentalDir, 'licenses/fast-png/LICENSE')),
      await readFile(join(repoRoot, 'packages/dental-core/node_modules/fast-png/LICENSE')),
      `${dentalId} must stage transitive fast-png LICENSE via @neurodesk/dental-core`,
    );
  }

  // Spot-check topofit stages unified catalog fflate license cleanly.
  const topofitDir = join(tempRoot, 'topofit');
  await stageAppLicenses({ repoRoot, app: findApp(registry, 'topofit'), distDir: topofitDir });
  assert.deepEqual(
    await readFile(join(topofitDir, 'licenses/fflate/LICENSE')),
    await readFile(join(repoRoot, 'apps/topofit/node_modules/fflate/LICENSE')),
  );

  // Spot-check multi-version transitive npm staging preserves distinct copyright texts without colliding.
  const multiVerRoot = join(tempRoot, 'multi-ver-repo');
  const multiVerDist = join(tempRoot, 'multi-ver-dist');
  await mkdir(join(multiVerRoot, 'apps', 'multi-ver', 'node_modules', 'shared-dep'), { recursive: true });
  await mkdir(join(multiVerRoot, 'packages', 'ws-multi', 'node_modules', 'shared-dep'), { recursive: true });
  await writeFile(join(multiVerRoot, 'apps', 'multi-ver', 'LICENSE'), 'MIT License\n');
  await writeFile(
    join(multiVerRoot, 'apps', 'multi-ver', 'package.json'),
    JSON.stringify({
      name: 'multi-ver',
      license: 'MIT',
      dependencies: { 'shared-dep': '1.0.0', '@neurodesk/ws-multi': 'workspace:*' },
    }),
  );
  await writeFile(join(multiVerRoot, 'apps', 'multi-ver', 'node_modules', 'shared-dep', 'package.json'), '{"name":"shared-dep","version":"1.0.0"}\n');
  await writeFile(join(multiVerRoot, 'apps', 'multi-ver', 'node_modules', 'shared-dep', 'LICENSE'), 'Shared Dep 1.0 License\n');
  await writeFile(join(multiVerRoot, 'packages', 'ws-multi', 'package.json'), '{"name":"@neurodesk/ws-multi","license":"MIT","dependencies":{"shared-dep":"2.0.0"}}\n');
  await writeFile(join(multiVerRoot, 'packages', 'ws-multi', 'node_modules', 'shared-dep', 'package.json'), '{"name":"shared-dep","version":"2.0.0"}\n');
  await writeFile(join(multiVerRoot, 'packages', 'ws-multi', 'node_modules', 'shared-dep', 'LICENSE'), 'Shared Dep 2.0 License\n');
  await stageAppLicenses({ repoRoot: multiVerRoot, app: { id: 'multi-ver', license: 'MIT' }, distDir: multiVerDist });
  assert.equal(await readFile(join(multiVerDist, 'licenses/shared-dep/LICENSE'), 'utf8'), 'Shared Dep 1.0 License\n');
  assert.equal(await readFile(join(multiVerDist, 'licenses/shared-dep-2.0.0/LICENSE'), 'utf8'), 'Shared Dep 2.0 License\n');
});

test('scripts/stage-app-licenses.mjs CLI stages licenses into --out', async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), 'neurodesk-stage-cli-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const { stdout } = await execFileAsync(
    process.execPath,
    [join(repoRoot, 'scripts/stage-app-licenses.mjs'), '--app', 'easy-mp2rage', '--out', outDir],
    { cwd: repoRoot },
  );
  assert.match(stdout, /Staged 9 license\/notice file\(s\) for easy-mp2rage/);
  assert.deepEqual(await walkFiles(outDir), [
    'CORRESPONDING-SOURCE.txt',
    'LICENSE',
    'NOTICE',
    'licenses/fflate/LICENSE',
    'licenses/geotiff/LICENSE',
    'licenses/niivue-dcm2niix/LICENSE',
    'licenses/niivue-dcm2niix/NOTICES',
    'licenses/zarrita/LICENSE',
    'licenses/zod/LICENSE',
  ]);
});

test('resolveAppLicenseFiles fails closed on missing non-MIT license, missing required npm notice, and conflicts', async (t) => {
  const fakeRoot = await mkdtemp(join(tmpdir(), 'neurodesk-license-fail-'));
  t.after(() => rm(fakeRoot, { recursive: true, force: true }));
  await writeFile(join(fakeRoot, 'LICENSE'), 'MIT License\n');

  await assert.rejects(
    resolveAppLicenseFiles({ repoRoot: fakeRoot, app: { id: 'missing-gpl', license: 'GPL-3.0-or-later' } }),
    /no LICENSE file resolved for non-MIT app/,
  );

  // Missing @niivue/meica LICENSE/NOTICE must fail closed (no silent fallback).
  await mkdir(join(fakeRoot, 'apps', 'broken-meica'), { recursive: true });
  await writeFile(join(fakeRoot, 'apps', 'broken-meica', 'LICENSE'), 'LGPL\n');
  await writeFile(
    join(fakeRoot, 'apps', 'broken-meica', 'package.json'),
    JSON.stringify({ name: 'broken-meica', license: 'LGPL-2.1-only', dependencies: { '@niivue/meica': '0.1.0' } }),
  );
  await assert.rejects(
    resolveAppLicenseFiles({ repoRoot: fakeRoot, app: { id: 'broken-meica', license: 'LGPL-2.1-only' } }),
    /required npm license\/notice file missing: @niivue\/meica\/LICENSE/,
  );

  // External dependency with no LICENSE file and no fallback/exemption must fail closed.
  await mkdir(join(fakeRoot, 'apps', 'no-dep-license'), { recursive: true });
  await writeFile(join(fakeRoot, 'apps', 'no-dep-license', 'LICENSE'), 'MIT License\n');
  await writeFile(
    join(fakeRoot, 'apps', 'no-dep-license', 'package.json'),
    JSON.stringify({ name: 'no-dep-license', license: 'MIT', dependencies: { 'mystery-pkg': '1.0.0' } }),
  );
  await assert.rejects(
    resolveAppLicenseFiles({ repoRoot: fakeRoot, app: { id: 'no-dep-license', license: 'MIT' } }),
    /external runtime dependency 'mystery-pkg' resolved no LICENSE\/NOTICE file/,
  );

  // Copyleft app outside a git checkout without GITHUB_SHA must fail closed rather than emitting a mutable branch link.
  await mkdir(join(fakeRoot, 'apps', 'no-git-gpl'), { recursive: true });
  await writeFile(join(fakeRoot, 'apps', 'no-git-gpl', 'LICENSE'), 'GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\n');
  const savedSha = process.env.GITHUB_SHA;
  delete process.env.GITHUB_SHA;
  try {
    await assert.rejects(
      resolveAppLicenseFiles({ repoRoot: fakeRoot, app: { id: 'no-git-gpl', license: 'GPL-3.0-or-later' } }),
      /cannot generate CORRESPONDING-SOURCE\.txt without a 40-character build commit SHA/,
    );
  } finally {
    if (savedSha !== undefined) process.env.GITHUB_SHA = savedSha;
  }

  // Transitive external dependency inside a reached workspace package with no LICENSE must fail closed.
  const transitiveRoot = await mkdtemp(join(tmpdir(), 'neurodesk-license-transitive-'));
  t.after(() => rm(transitiveRoot, { recursive: true, force: true }));
  await mkdir(join(transitiveRoot, 'apps', 'transitive-missing'), { recursive: true });
  await mkdir(join(transitiveRoot, 'packages', 'transitive-helper'), { recursive: true });
  await writeFile(join(transitiveRoot, 'apps', 'transitive-missing', 'LICENSE'), 'MIT License\n');
  await writeFile(
    join(transitiveRoot, 'apps', 'transitive-missing', 'package.json'),
    JSON.stringify({ name: 'transitive-missing', license: 'MIT', dependencies: { '@neurodesk/transitive-helper': 'workspace:*' } }),
  );
  await writeFile(
    join(transitiveRoot, 'packages', 'transitive-helper', 'package.json'),
    JSON.stringify({ name: '@neurodesk/transitive-helper', license: 'MIT', dependencies: { 'mystery-transitive': '1.0.0' } }),
  );
  await assert.rejects(
    resolveAppLicenseFiles({ repoRoot: transitiveRoot, app: { id: 'transitive-missing', license: 'MIT' } }),
    /external runtime dependency 'mystery-transitive' resolved no LICENSE\/NOTICE file/,
  );

  // Same-version byte conflict across two workspace copies must fail closed even when one copy
  // matches a different primary version's bytes.
  const sameVerRoot = await mkdtemp(join(tmpdir(), 'neurodesk-license-same-ver-'));
  t.after(() => rm(sameVerRoot, { recursive: true, force: true }));
  await mkdir(join(sameVerRoot, 'apps', 'same-ver', 'node_modules', 'shared-dep'), { recursive: true });
  await mkdir(join(sameVerRoot, 'packages', 'ws-a', 'node_modules', 'shared-dep'), { recursive: true });
  await mkdir(join(sameVerRoot, 'packages', 'ws-b', 'node_modules', 'shared-dep'), { recursive: true });
  await writeFile(join(sameVerRoot, 'apps', 'same-ver', 'LICENSE'), 'MIT License\n');
  await writeFile(
    join(sameVerRoot, 'apps', 'same-ver', 'package.json'),
    JSON.stringify({
      name: 'same-ver',
      license: 'MIT',
      dependencies: { 'shared-dep': '1.0.0', '@neurodesk/ws-a': 'workspace:*', '@neurodesk/ws-b': 'workspace:*' },
    }),
  );
  await writeFile(join(sameVerRoot, 'apps', 'same-ver', 'node_modules', 'shared-dep', 'package.json'), '{"name":"shared-dep","version":"1.0.0"}\n');
  await writeFile(join(sameVerRoot, 'apps', 'same-ver', 'node_modules', 'shared-dep', 'LICENSE'), 'License Text A\n');
  await writeFile(join(sameVerRoot, 'packages', 'ws-a', 'package.json'), '{"name":"@neurodesk/ws-a","license":"MIT","dependencies":{"shared-dep":"2.0.0"}}\n');
  await writeFile(join(sameVerRoot, 'packages', 'ws-a', 'node_modules', 'shared-dep', 'package.json'), '{"name":"shared-dep","version":"2.0.0"}\n');
  await writeFile(join(sameVerRoot, 'packages', 'ws-a', 'node_modules', 'shared-dep', 'LICENSE'), 'License Text B\n');
  await writeFile(join(sameVerRoot, 'packages', 'ws-b', 'package.json'), '{"name":"@neurodesk/ws-b","license":"MIT","dependencies":{"shared-dep":"2.0.0"}}\n');
  await writeFile(join(sameVerRoot, 'packages', 'ws-b', 'node_modules', 'shared-dep', 'package.json'), '{"name":"shared-dep","version":"2.0.0"}\n');
  await writeFile(join(sameVerRoot, 'packages', 'ws-b', 'node_modules', 'shared-dep', 'LICENSE'), 'License Text A\n');
  await assert.rejects(
    resolveAppLicenseFiles({ repoRoot: sameVerRoot, app: { id: 'same-ver', license: 'MIT' } }),
    /conflicting license\/notice files for shared-dep@2\.0\.0/,
  );

  // Identical generated inline fallback and file license plus an extra NOTICE must merge cleanly in
  // both occurrence orders (generated-first and file-first).
  const fallbackOrderRoot = await mkdtemp(join(tmpdir(), 'neurodesk-license-fallback-order-'));
  t.after(() => rm(fallbackOrderRoot, { recursive: true, force: true }));
  await mkdir(join(fallbackOrderRoot, 'apps', 'gen-first', 'node_modules', '@niivue', 'niivue'), { recursive: true });
  await mkdir(join(fallbackOrderRoot, 'apps', 'file-first', 'node_modules', '@niivue', 'niivue'), { recursive: true });
  await mkdir(join(fallbackOrderRoot, 'packages', 'ws-file', 'node_modules', '@niivue', 'niivue'), { recursive: true });
  await mkdir(join(fallbackOrderRoot, 'packages', 'ws-gen', 'node_modules', '@niivue', 'niivue'), { recursive: true });
  await writeFile(join(fallbackOrderRoot, 'apps', 'gen-first', 'LICENSE'), 'MIT License\n');
  await writeFile(join(fallbackOrderRoot, 'apps', 'file-first', 'LICENSE'), 'MIT License\n');
  await writeFile(
    join(fallbackOrderRoot, 'apps', 'gen-first', 'package.json'),
    JSON.stringify({ name: 'gen-first', license: 'MIT', dependencies: { '@niivue/niivue': '0.62.1', '@neurodesk/ws-file': 'workspace:*' } }),
  );
  await writeFile(
    join(fallbackOrderRoot, 'apps', 'file-first', 'package.json'),
    JSON.stringify({ name: 'file-first', license: 'MIT', dependencies: { '@niivue/niivue': '1.0.0', '@neurodesk/ws-gen': 'workspace:*' } }),
  );
  await writeFile(join(fallbackOrderRoot, 'packages', 'ws-file', 'package.json'), '{"name":"@neurodesk/ws-file","license":"MIT","dependencies":{"@niivue/niivue":"1.0.0"}}\n');
  await writeFile(join(fallbackOrderRoot, 'packages', 'ws-gen', 'package.json'), '{"name":"@neurodesk/ws-gen","license":"MIT","dependencies":{"@niivue/niivue":"0.62.1"}}\n');
  await writeFile(join(fallbackOrderRoot, 'apps', 'gen-first', 'node_modules', '@niivue', 'niivue', 'package.json'), '{"name":"@niivue/niivue","version":"0.62.1"}\n');
  await writeFile(join(fallbackOrderRoot, 'packages', 'ws-gen', 'node_modules', '@niivue', 'niivue', 'package.json'), '{"name":"@niivue/niivue","version":"0.62.1"}\n');
  const niivueFallback = (await resolveAppLicenseFiles({ repoRoot, app: findApp(await loadAppsRegistry(), 'niimath') }))
    .find((entry) => entry.dest === 'licenses/niivue-niivue/LICENSE').content;
  for (const dir of [
    join(fallbackOrderRoot, 'packages', 'ws-file', 'node_modules', '@niivue', 'niivue'),
    join(fallbackOrderRoot, 'apps', 'file-first', 'node_modules', '@niivue', 'niivue'),
  ]) {
    await writeFile(join(dir, 'package.json'), '{"name":"@niivue/niivue","version":"1.0.0"}\n');
    await writeFile(join(dir, 'LICENSE'), niivueFallback);
    await writeFile(join(dir, 'NOTICE'), 'Extra notice\n');
  }
  const genFirstFiles = await resolveAppLicenseFiles({ repoRoot: fallbackOrderRoot, app: { id: 'gen-first', license: 'MIT' } });
  const fileFirstFiles = await resolveAppLicenseFiles({ repoRoot: fallbackOrderRoot, app: { id: 'file-first', license: 'MIT' } });
  for (const files of [genFirstFiles, fileFirstFiles]) {
    const dests = files.map((entry) => entry.dest);
    assert.ok(dests.includes('licenses/niivue-niivue/LICENSE'));
    assert.ok(dests.includes('licenses/niivue-niivue/NOTICE'));
  }

  // Conflicting @niivue/meica versions must fail closed.
  const meicaConflictRoot = await mkdtemp(join(tmpdir(), 'neurodesk-license-meica-conflict-'));
  t.after(() => rm(meicaConflictRoot, { recursive: true, force: true }));
  await mkdir(join(meicaConflictRoot, 'apps', 'meica-conflict', 'node_modules', '@niivue', 'meica'), { recursive: true });
  await mkdir(join(meicaConflictRoot, 'packages', 'ws-meica', 'node_modules', '@niivue', 'meica'), { recursive: true });
  await writeFile(join(meicaConflictRoot, 'apps', 'meica-conflict', 'LICENSE'), 'LGPL\n');
  await writeFile(
    join(meicaConflictRoot, 'apps', 'meica-conflict', 'package.json'),
    JSON.stringify({ name: 'meica-conflict', license: 'LGPL-2.1-only', dependencies: { '@niivue/meica': '0.1.20261018', '@neurodesk/ws-meica': 'workspace:*' } }),
  );
  await writeFile(join(meicaConflictRoot, 'packages', 'ws-meica', 'package.json'), '{"name":"@neurodesk/ws-meica","license":"LGPL-2.1-only","dependencies":{"@niivue/meica":"0.1.20261021"}}\n');
  for (const [dir, ver] of [
    [join(meicaConflictRoot, 'apps', 'meica-conflict', 'node_modules', '@niivue', 'meica'), '0.1.20261018'],
    [join(meicaConflictRoot, 'packages', 'ws-meica', 'node_modules', '@niivue', 'meica'), '0.1.20261021'],
  ]) {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@niivue/meica', version: ver }));
    await writeFile(join(dir, 'LICENSE'), 'LGPL\n');
    await writeFile(join(dir, 'NOTICE'), 'Notice\n');
  }
  await assert.rejects(
    resolveAppLicenseFiles({ repoRoot: meicaConflictRoot, app: { id: 'meica-conflict', license: 'LGPL-2.1-only' } }),
    /conflicting @niivue\/meica versions/,
  );

  // Conflicting LICENSE-EXTRA files with differing bytes between apps/ and packages/ must throw.
  await mkdir(join(fakeRoot, 'apps', 'conflict'), { recursive: true });
  await mkdir(join(fakeRoot, 'packages', 'conflict'), { recursive: true });
  await writeFile(join(fakeRoot, 'apps', 'conflict', 'LICENSE'), 'BSD 2-Clause\n');
  await writeFile(join(fakeRoot, 'apps', 'conflict', 'LICENSE-EXTRA'), 'Version A\n');
  await writeFile(join(fakeRoot, 'packages', 'conflict', 'package.json'), '{"name":"conflict","license":"BSD-2-Clause"}\n');
  await writeFile(join(fakeRoot, 'packages', 'conflict', 'LICENSE-EXTRA'), 'Version B\n');
  await assert.rejects(
    resolveAppLicenseFiles({ repoRoot: fakeRoot, app: { id: 'conflict', license: 'BSD-2-Clause' } }),
    /conflicting license\/notice files/,
  );
});
