import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

// Top-level license and notice files recognized inside an app or package directory.
export const LICENSE_FILE_PATTERN = /^(?:LICENSE(?:[.-].+)?|NOTICES?(?:\..+)?|THIRD[-_]PARTY(?:[-_](?:NOTICES|LICENSES))?(?:\..+)?|COPYING(?:\..+)?)$/i;

// Copyleft SPDX identifiers that require corresponding-source delivery instructions.
export const COPYLEFT_LICENSE_IDS = new Set([
  'AGPL-3.0-only',
  'AGPL-3.0-or-later',
  'GPL-3.0-only',
  'GPL-3.0-or-later',
  'LGPL-2.1-only',
  'LGPL-2.1-or-later',
  'LGPL-3.0-only',
  'LGPL-3.0-or-later',
]);

// Apps whose paired `packages/<id>/` directory is a distinct deliverable with a
// different license and must NOT be merged into the web app root.
// - `qsmbly`: MIT web app vs GPL-3.0-only native QSMxT archive in `packages/qsmbly`.
// - `fastprep`: GPL-3.0-or-later combined web app vs Apache-2.0 orchestration package
//   in `packages/fastprep` (staged under `licenses/fastprep-package/`).
export const EXCLUDED_PAIRED_PACKAGES = new Set(['qsmbly', 'fastprep']);

// Non-dependency vendored code inside app trees whose license texts live in subdirectories.
const APP_EXTRA_VENDOR_FILES = Object.freeze({
  dwi2trx: [
    ['apps/dwi2trx/vendor/gpu-streamlines/LICENSE', 'licenses/gpu-streamlines/LICENSE'],
  ],
  spinalcordtoolbox: [
    ['apps/spinalcordtoolbox/vendor/sct/LICENSE', 'licenses/sct/LICENSE'],
    ['apps/spinalcordtoolbox/vendor/sct/GPL-3.0-LICENSE', 'licenses/sct/GPL-3.0-LICENSE'],
  ],
});

// Pinned upstream gitHead commits (from npm registry metadata) for each shipped
// @niivue/meica version, so CORRESPONDING-SOURCE.txt links to the exact source tree.
const MEICA_UPSTREAM_COMMITS = Object.freeze({
  '0.1.20261018': '1582ce4733a91ceec8b77e8436170a976e7a2913',
  '0.1.20261021': '2dbdcbd6011e75c059722101ae1bbc83e5211014',
});

// External npm packages whose tarballs omit a LICENSE file on npm, mapped to a
// canonical checked-in license text in this repository.
// Note: Pyodide 0.27.0's npm package.json says Apache-2.0, while upstream Pyodide
// 0.27.0 itself is licensed under MPL-2.0 (https://github.com/pyodide/pyodide/blob/0.27.0/LICENSE).
const NPM_REPO_FALLBACK_LICENSES = Object.freeze({
  // @duckdb/duckdb-wasm 1.30.0: https://github.com/duckdb/duckdb-wasm/blob/7a914dccce44397b9a2a7899621989b49a20390c/LICENSE
  '@duckdb/duckdb-wasm': [['apps/format-converter/vendor/duckdb-wasm/LICENSE', 'LICENSE']],
  'onnxruntime-web': [['exes/node-cli/licenses/onnxruntime-LICENSE', 'LICENSE']],
  pyodide: [['packages/degibbs/LICENSE', 'LICENSE']],
});

// External npm packages whose tarballs omit a LICENSE file on npm, mapped to their
// verbatim upstream license text when no identical standalone file exists in repo.
const NPM_INLINE_FALLBACK_LICENSES = Object.freeze({
  '@niivue/dicom-loader': [
    [
      'LICENSE',
      [
        'BSD 2-Clause License',
        '',
        'Copyright (c) 2021, Niivue',
        'All rights reserved.',
        '',
        'Redistribution and use in source and binary forms, with or without',
        'modification, are permitted provided that the following conditions are met:',
        '',
        '1. Redistributions of source code must retain the above copyright notice, this',
        '   list of conditions and the following disclaimer.',
        '',
        '2. Redistributions in binary form must reproduce the above copyright notice,',
        '   this list of conditions and the following disclaimer in the documentation',
        '   and/or other materials provided with the distribution.',
        '',
        'THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"',
        'AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE',
        'IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE',
        'DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE',
        'FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL',
        'DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR',
        'SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER',
        'CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,',
        'OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE',
        'OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.',
        '',
      ].join('\n'),
    ],
  ],
  '@niivue/niivue': [
    [
      'LICENSE',
      [
        'BSD 2-Clause License',
        '',
        'Copyright (c) 2021, Niivue',
        'All rights reserved.',
        '',
        'Redistribution and use in source and binary forms, with or without',
        'modification, are permitted provided that the following conditions are met:',
        '',
        '1. Redistributions of source code must retain the above copyright notice, this',
        '   list of conditions and the following disclaimer.',
        '',
        '2. Redistributions in binary form must reproduce the above copyright notice,',
        '   this list of conditions and the following disclaimer in the documentation',
        '   and/or other materials provided with the distribution.',
        '',
        'THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"',
        'AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE',
        'IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE',
        'DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE',
        'FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL',
        'DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR',
        'SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER',
        'CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,',
        'OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE',
        'OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.',
        '',
      ].join('\n'),
    ],
  ],
  '@niivue/nv-ext-em': [
    [
      'LICENSE',
      [
        'BSD 2-Clause License',
        '',
        'Copyright (c) 2021-2026, Niivue',
        'All rights reserved.',
        '',
        'Redistribution and use in source and binary forms, with or without',
        'modification, are permitted provided that the following conditions are met:',
        '',
        '1. Redistributions of source code must retain the above copyright notice, this',
        '   list of conditions and the following disclaimer.',
        '',
        '2. Redistributions in binary form must reproduce the above copyright notice,',
        '   this list of conditions and the following disclaimer in the documentation',
        '   and/or other materials provided with the distribution.',
        '',
        'THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"',
        'AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE',
        'IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE',
        'DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE',
        'FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL',
        'DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR',
        'SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER',
        'CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,',
        'OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE',
        'OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.',
        '',
      ].join('\n'),
    ],
  ],
  '@niivue/nv-ext-tile': [
    [
      'LICENSE',
      [
        'BSD 2-Clause License',
        '',
        'Copyright (c) 2021-2026, Niivue',
        'All rights reserved.',
        '',
        'Redistribution and use in source and binary forms, with or without',
        'modification, are permitted provided that the following conditions are met:',
        '',
        '1. Redistributions of source code must retain the above copyright notice, this',
        '   list of conditions and the following disclaimer.',
        '',
        '2. Redistributions in binary form must reproduce the above copyright notice,',
        '   this list of conditions and the following disclaimer in the documentation',
        '   and/or other materials provided with the distribution.',
        '',
        'THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"',
        'AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE',
        'IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE',
        'DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE',
        'FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL',
        'DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR',
        'SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER',
        'CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,',
        'OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE',
        'OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.',
        '',
      ].join('\n'),
    ],
  ],
  '@niivue/reproin': [
    [
      'LICENSE',
      [
        'BSD 2-Clause License',
        '',
        'Copyright (c) 2026, rordenlab / NiiVue developers (https://github.com/rordenlab/reproin-rs)',
        '',
        'Redistribution and use in source and binary forms, with or without',
        'modification, are permitted provided that the following conditions are met:',
        '',
        '1. Redistributions of source code must retain the above copyright notice, this',
        '   list of conditions and the following disclaimer.',
        '',
        '2. Redistributions in binary form must reproduce the above copyright notice,',
        '   this list of conditions and the following disclaimer in the documentation',
        '   and/or other materials provided with the distribution.',
        '',
        'THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"',
        'AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE',
        'IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE',
        'DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE',
        'FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL',
        'DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR',
        'SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER',
        'CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,',
        'OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE',
        'OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.',
        '',
      ].join('\n'),
    ],
  ],
  '@uiw/react-codemirror': [
    [
      'LICENSE',
      [
        'MIT License',
        '',
        'Copyright (c) 2021 kenny wong (https://github.com/uiwjs/react-codemirror)',
        '',
        'Permission is hereby granted, free of charge, to any person obtaining a copy',
        'of this software and associated documentation files (the "Software"), to deal',
        'in the Software without restriction, including without limitation the rights',
        'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell',
        'copies of the Software, and to permit persons to whom the Software is',
        'furnished to do so, subject to the following conditions:',
        '',
        'The above copyright notice and this permission notice shall be included in all',
        'copies or substantial portions of the Software.',
        '',
        'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
        'IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,',
        'FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE',
        'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER',
        'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,',
        'OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE',
        'SOFTWARE.',
        '',
      ].join('\n'),
    ],
  ],
  'clipper-lib': [
    [
      'LICENSE',
      [
        'clipper-lib 6.4.2 (https://sourceforge.net/projects/jsclipper/)',
        'Copyright Angus Johnson 2010-2017',
        'Includes Tom Wu\'s BigInteger (jsbn), Copyright (c) 2005-2009 Tom Wu',
        '(http://www-cs-students.stanford.edu/~tjw/jsbn/LICENSE).',
        '',
        'Boost Software License - Version 1.0 - August 17th, 2003',
        '',
        'Permission is hereby granted, free of charge, to any person or organization',
        'obtaining a copy of the software and accompanying documentation covered by',
        'this license (the "Software") to use, reproduce, display, distribute,',
        'execute, and transmit the Software, and to prepare derivative works of the',
        'Software, and to permit third-parties to whom the Software is furnished to',
        'do so, all subject to the following:',
        '',
        'The copyright notices in the Software and this entire statement, including',
        'the above license grant, this restriction and the following disclaimer,',
        'must be included in all copies of the Software, in whole or in part, and',
        'all derivative works of the Software, unless such copies or derivative',
        'works are solely in the form of machine-executable object code generated by',
        'a source language processor.',
        '',
        'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
        'IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,',
        'FITNESS FOR A PARTICULAR PURPOSE, TITLE AND NON-INFRINGEMENT. IN NO EVENT',
        'SHALL THE COPYRIGHT HOLDERS OR ANYONE DISTRIBUTING THE SOFTWARE BE LIABLE',
        'FOR ANY DAMAGES OR OTHER LIABILITY, WHETHER IN CONTRACT, TORT OR OTHERWISE,',
        'ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER',
        'DEALINGS IN THE SOFTWARE.',
        '',
      ].join('\n'),
    ],
  ],
  // FreeBrowse (https://github.com/freesurfer/freebrowse/blob/v2.6.2/LICENSE):
  // published npm tarball omits the root BSD 2-Clause LICENSE file (frontend/package.json says MIT,
  // while the repository's root LICENSE is BSD 2-Clause; we stage the root text).
  freebrowse: [
    [
      'LICENSE',
      [
        'BSD 2-Clause License',
        '',
        'Copyright (c) 2025',
        'Laboratories for Computational Imaging (LCN), Martinos Center at ',
        'Massachusetts General Hospital (MGH)',
        ' ',
        'All rights reserved.',
        '',
        'Redistribution and use in source and binary forms, with or without',
        'modification, are permitted provided that the following conditions are met:',
        '',
        '1. Redistributions of source code must retain the above copyright notice, this',
        '   list of conditions and the following disclaimer.',
        '',
        '2. Redistributions in binary form must reproduce the above copyright notice,',
        '   this list of conditions and the following disclaimer in the documentation',
        '   and/or other materials provided with the distribution.',
        '',
        'THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"',
        'AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE',
        'IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE',
        'DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE',
        'FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL',
        'DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR',
        'SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER',
        'CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,',
        'OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE',
        'OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.',
        '',
      ].join('\n'),
    ],
  ],
});

// External dependencies explicitly exempted from browser bundle license staging,
// with a documented reason (e.g. Node-only CLI/test runtimes not shipped to browsers).
export const NODE_ONLY_NPM_EXEMPTIONS = Object.freeze({
  '@libav.js/variant-vp9-opus': 'Node.js CLI video encoder only (packages/mri2vid); browser apps use WebCodecs/MediaRecorder',
  'onnxruntime-node': 'Node.js CLI/test runtime only; never bundled into browser web distributions',
});

// Copyleft npm packages that MUST resolve their LICENSE and NOTICE from the installed
// pinned dependency (fail closed; never silently skipped).
const REQUIRED_NPM_NOTICE_FILES = Object.freeze({
  '@niivue/meica': ['LICENSE', 'NOTICE'],
});

const workspacePackageCache = new Map();
const buildCommitCache = new Map();

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

async function listTopLevelLicenseFiles(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && LICENSE_FILE_PATTERN.test(entry.name))
    .map((entry) => ({ name: entry.name, source: join(directory, entry.name) }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

async function sameBytes(leftPath, rightPath) {
  const [left, right] = await Promise.all([readFile(leftPath), readFile(rightPath)]);
  return Buffer.compare(left, right) === 0;
}

async function loadWorkspacePackagesByName(root) {
  if (workspacePackageCache.has(root)) return workspacePackageCache.get(root);
  const byName = new Map();
  const packagesDir = join(root, 'packages');
  if (await isDirectory(packagesDir)) {
    for (const entry of await readdir(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = join(packagesDir, entry.name);
      const pkgPath = join(dir, 'package.json');
      if (!(await isFile(pkgPath))) continue;
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
      if (pkg.name) {
        byName.set(pkg.name, { id: entry.name, dir, pkg });
      }
    }
  }
  workspacePackageCache.set(root, byName);
  return byName;
}

function resolveBuildCommit(root) {
  if (/^[0-9a-f]{40}$/i.test(process.env.GITHUB_SHA ?? '')) {
    return process.env.GITHUB_SHA.toLowerCase();
  }
  if (buildCommitCache.has(root)) return buildCommitCache.get(root);
  let sha = null;
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (/^[0-9a-f]{40}$/i.test(out)) sha = out.toLowerCase();
  } catch {
    sha = null;
  }
  buildCommitCache.set(root, sha);
  return sha;
}

async function resolveNpmPackageDir(root, basePackageJsonPath, pkgName) {
  const direct = join(dirname(basePackageJsonPath), 'node_modules', pkgName);
  if (await isDirectory(direct)) return direct;
  try {
    const req = createRequire(basePackageJsonPath);
    return dirname(req.resolve(`${pkgName}/package.json`));
  } catch {
    return null;
  }
}

function sanitizePackageDirName(pkgName) {
  return pkgName.replace(/^@/, '').replaceAll('/', '-');
}

function sanitizeVersionSegment(version) {
  return String(version).replace(/[^A-Za-z0-9._-]/g, '-');
}

async function readStagedBytes(entry) {
  return entry.source ? readFile(entry.source) : Buffer.from(entry.content, 'utf8');
}

async function readInstalledPackageVersion(depDir) {
  if (!depDir) return null;
  const pkgPath = join(depDir, 'package.json');
  if (!(await isFile(pkgPath))) return null;
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : null;
}

function hasCopyleftLicense(licenseExpression) {
  const tokens = (licenseExpression ?? '').match(/[A-Za-z0-9.-]+/g) ?? [];
  return tokens.some((token) => COPYLEFT_LICENSE_IDS.has(token));
}

function buildCorrespondingSourceText({ app, appPkg, buildCommit, workspaceDeps, installedMeica }) {
  if (!buildCommit || !/^[0-9a-f]{40}$/i.test(buildCommit)) {
    throw new Error(`${app.id}: cannot generate CORRESPONDING-SOURCE.txt without a 40-character build commit SHA (set GITHUB_SHA or run inside a git checkout)`);
  }
  const version = appPkg?.version ?? 'unknown';
  const lines = [
    `${app.title || app.id} (${app.id}) — Corresponding Source Information`,
    `Package version: ${version}`,
    `Declared license: ${app.license}`,
    '',
    'Repository and exact build commit:',
    '  https://github.com/neurodesk/webapps',
    `  Build commit: ${buildCommit}`,
    `  App source tree: https://github.com/neurodesk/webapps/tree/${buildCommit}/apps/${app.id}`,
  ];
  if (app.source && app.source !== 'neurodesk/webapps@local') {
    lines.push(`  Pinned upstream source: ${app.source}`);
  }
  lines.push('', 'Build from source:');
  if (app.id === 'easy-mp2rage') {
    lines.push('  Rust crates: apps/easy-mp2rage/crates/ (compiled to packages/easy-mp2rage/wasm/)');
    lines.push('  pnpm install --frozen-lockfile');
    lines.push('  pnpm --filter @neurodesk/easy-mp2rage build:wasm');
    lines.push('  pnpm --filter easy-mp2rage build');
  } else {
    lines.push('  pnpm install --frozen-lockfile');
    lines.push(`  pnpm --filter ${app.id} build`);
  }
  if (workspaceDeps.length > 0) {
    lines.push('', 'Workspace packages bundled from this repository:');
    for (const dep of workspaceDeps) {
      lines.push(`  - ${dep.pkg.name} (packages/${dep.id}, version ${dep.pkg.version}, license ${dep.pkg.license})`);
    }
  }
  if (installedMeica) {
    const meicaRuntimeDir = app.id === 'me-ica' ? 'meica-wasm/single' : 'meica/single';
    lines.push(
      '',
      'LGPL-2.1-only WebAssembly module (@niivue/meica):',
      `  Installed npm package: @niivue/meica@${installedMeica.version}`,
      '  Upstream source repository: https://github.com/niivue/meica-rs',
      `  Pinned upstream commit: ${installedMeica.commit}`,
      `  Pinned upstream source tree: https://github.com/niivue/meica-rs/tree/${installedMeica.commit}`,
      '  Rebuild WASM from source: cd js && npm run build',
      `  Runtime asset path: ${meicaRuntimeDir}/meica_wasm.js and ${meicaRuntimeDir}/meica_wasm_bg.wasm`,
      '  The module is loaded separately at runtime and may be rebuilt from source and replaced independently.',
    );
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Resolves the deterministic set of license, notice, and corresponding-source files
 * that must ship with an app's web distribution. Fails closed on missing non-MIT
 * licenses, missing external npm license files (unless explicitly exempted), unpinned
 * copyleft npm sources, or conflicting destinations with differing bytes.
 */
export async function resolveAppLicenseFiles({ repoRoot, app }) {
  const root = resolve(repoRoot);
  const appDir = join(root, 'apps', app.id);
  const pkgDir = join(root, 'packages', app.id);
  const staged = new Map();

  const addFile = async (dest, source) => {
    if (!(await isFile(source))) {
      throw new Error(`${app.id}: missing license/notice source file ${source}`);
    }
    const existing = staged.get(dest);
    if (!existing) {
      staged.set(dest, { source });
      return;
    }
    if (existing.source === source) return;
    const [existingBytes, candidateBytes] = await Promise.all([
      readStagedBytes(existing),
      readFile(source),
    ]);
    if (Buffer.compare(existingBytes, candidateBytes) === 0) return;
    throw new Error(
      `${app.id}: conflicting license/notice files map to '${dest}': ${existing.source ?? '<generated>'} vs ${source}`,
    );
  };

  const addGenerated = async (dest, content) => {
    const existing = staged.get(dest);
    if (!existing) {
      staged.set(dest, { content });
      return;
    }
    if (existing.content === content) return;
    const existingBytes = await readStagedBytes(existing);
    if (Buffer.compare(existingBytes, Buffer.from(content, 'utf8')) === 0) return;
    throw new Error(`${app.id}: generated file '${dest}' collides with staged entry`);
  };

  // 1. App-level files (`apps/<id>/`, plus `apps/<id>/web/LICENSE` for static-web layouts).
  for (const { name, source } of await listTopLevelLicenseFiles(appDir)) {
    await addFile(name, source);
  }
  const webLicense = join(appDir, 'web', 'LICENSE');
  if (!staged.has('LICENSE') && await isFile(webLicense)) {
    await addFile('LICENSE', webLicense);
  }

  // 2. Paired workspace package (`packages/<id>/`), unless explicitly excluded.
  if (!EXCLUDED_PAIRED_PACKAGES.has(app.id) && await isFile(join(pkgDir, 'package.json'))) {
    for (const { name, source } of await listTopLevelLicenseFiles(pkgDir)) {
      if (name === 'LICENSE') {
        if (!staged.has('LICENSE')) {
          await addFile('LICENSE', source);
        } else if (!(await sameBytes(staged.get('LICENSE').source, source))) {
          // Preserve distinct paired-package copyright/license text (e.g. niimath).
          await addFile(`licenses/${app.id}-package/LICENSE`, source);
        }
        continue;
      }
      if (name === 'NOTICE') {
        if (!staged.has('NOTICE')) {
          await addFile('NOTICE', source);
        } else if (!(await sameBytes(staged.get('NOTICE').source, source))) {
          // Preserve both app-level and package-level notices when their contents differ.
          await addFile(`licenses/${app.id}-package/NOTICE`, source);
        }
        continue;
      }
      await addFile(name, source);
    }
  }

  // 3. Automatic transitive workspace (`@neurodesk/*`) dependency license/notice staging.
  const appPkgPath = join(appDir, 'package.json');
  const appPkg = await isFile(appPkgPath) ? JSON.parse(await readFile(appPkgPath, 'utf8')) : null;
  const workspaceByName = await loadWorkspacePackagesByName(root);
  const visitedWorkspace = new Set();
  const reachedWorkspaceDeps = [];
  const queue = Object.keys(appPkg?.dependencies ?? []);

  while (queue.length > 0) {
    const depName = queue.shift();
    if (visitedWorkspace.has(depName)) continue;
    const ws = workspaceByName.get(depName);
    if (!ws) continue;
    visitedWorkspace.add(depName);
    // qsmbly's native GPL package is a distinct deliverable not bundled into the MIT web app.
    if (app.id === 'qsmbly' && ws.id === 'qsmbly') continue;
    reachedWorkspaceDeps.push(ws);
    for (const transitive of Object.keys(ws.pkg.dependencies ?? {})) {
      if (!visitedWorkspace.has(transitive) && workspaceByName.has(transitive)) {
        queue.push(transitive);
      }
    }
  }
  reachedWorkspaceDeps.sort((left, right) => left.id.localeCompare(right.id));

  for (const ws of reachedWorkspaceDeps) {
    // Non-excluded paired packages were already handled in step 2.
    if (ws.id === app.id && !EXCLUDED_PAIRED_PACKAGES.has(app.id)) continue;
    if (ws.pkg.license === 'MIT') continue;
    const subdir = ws.id === app.id ? `${ws.id}-package` : ws.id;
    for (const { name, source } of await listTopLevelLicenseFiles(ws.dir)) {
      await addFile(`licenses/${subdir}/${name}`, source);
    }
  }

  // 4. External runtime npm dependencies declared in apps/<id>/package.json or any
  // reached @neurodesk/* workspace package.
  let installedMeica = null;
  const externalOwners = new Map();
  const recordExternalDep = (depName, ownerPkgPath, isDirect) => {
    if (workspaceByName.has(depName) || Object.hasOwn(NODE_ONLY_NPM_EXEMPTIONS, depName)) return;
    if (!externalOwners.has(depName)) externalOwners.set(depName, []);
    externalOwners.get(depName).push({ ownerPkgPath, isDirect });
  };
  for (const depName of Object.keys(appPkg?.dependencies ?? {})) {
    recordExternalDep(depName, appPkgPath, true);
  }
  for (const ws of reachedWorkspaceDeps) {
    const wsPkgPath = join(ws.dir, 'package.json');
    for (const depName of Object.keys(ws.pkg.dependencies ?? {})) {
      recordExternalDep(depName, wsPkgPath, false);
    }
  }

  for (const depName of [...externalOwners.keys()].sort()) {
    const subdir = sanitizePackageDirName(depName);
    const owners = externalOwners.get(depName);
    const resolvedByKey = new Map();
    for (const { ownerPkgPath, isDirect } of owners) {
      const depDir = await resolveNpmPackageDir(root, ownerPkgPath, depName);
      const version = await readInstalledPackageVersion(depDir);
      const key = `${depDir ?? ''}\0${version ?? ''}`;
      const existing = resolvedByKey.get(key);
      if (!existing) {
        resolvedByKey.set(key, { depDir, version, isDirect });
      } else if (isDirect) {
        existing.isDirect = true;
      }
    }
    const occurrences = [...resolvedByKey.values()].sort((left, right) => {
      if (left.isDirect !== right.isDirect) return left.isDirect ? -1 : 1;
      const versionCmp = (left.version ?? '').localeCompare(right.version ?? '');
      if (versionCmp !== 0) return versionCmp;
      return (left.depDir ?? '').localeCompare(right.depDir ?? '');
    });

    const byVersion = new Map();
    for (const occ of occurrences) {
      const { depDir, version } = occ;
      const entries = [];
      const seenNames = new Set();
      if (depDir) {
        for (const { name, source } of await listTopLevelLicenseFiles(depDir)) {
          entries.push({ name, source });
          seenNames.add(name);
        }
        if (depName === '@niivue/meica') {
          const meicaPkg = JSON.parse(await readFile(join(depDir, 'package.json'), 'utf8'));
          const commit = MEICA_UPSTREAM_COMMITS[meicaPkg.version];
          if (!commit) {
            throw new Error(`${app.id}: @niivue/meica@${meicaPkg.version} has no pinned upstream commit in MEICA_UPSTREAM_COMMITS`);
          }
          if (installedMeica && installedMeica.version !== meicaPkg.version) {
            throw new Error(`${app.id}: conflicting @niivue/meica versions: ${installedMeica.version} vs ${meicaPkg.version}`);
          }
          installedMeica = { version: meicaPkg.version, commit };
        }
      }
      for (const [relativeSource, destName] of NPM_REPO_FALLBACK_LICENSES[depName] ?? []) {
        if (!seenNames.has(destName)) {
          entries.push({ name: destName, source: join(root, relativeSource) });
          seenNames.add(destName);
        }
      }
      for (const [destName, content] of NPM_INLINE_FALLBACK_LICENSES[depName] ?? []) {
        if (!seenNames.has(destName)) {
          entries.push({ name: destName, content });
          seenNames.add(destName);
        }
      }
      for (const requiredFile of REQUIRED_NPM_NOTICE_FILES[depName] ?? []) {
        if (!seenNames.has(requiredFile)) {
          throw new Error(`${app.id}: required npm license/notice file missing: ${depName}/${requiredFile}`);
        }
      }
      if (entries.length === 0) {
        throw new Error(
          `${app.id}: external runtime dependency '${depName}' resolved no LICENSE/NOTICE file; add a fallback or explicit Node-only exemption`,
        );
      }

      // Validate copies of the same version against each other before cross-version deduplication.
      const versionKey = version ?? '';
      let group = byVersion.get(versionKey);
      if (!group) {
        group = { version, isDirect: occ.isDirect, entriesByName: new Map() };
        byVersion.set(versionKey, group);
      } else if (occ.isDirect) {
        group.isDirect = true;
      }
      for (const entry of entries) {
        const existing = group.entriesByName.get(entry.name);
        if (!existing) {
          group.entriesByName.set(entry.name, entry);
          continue;
        }
        const [existingBytes, candidateBytes] = await Promise.all([
          readStagedBytes(existing),
          readStagedBytes(entry),
        ]);
        if (Buffer.compare(existingBytes, candidateBytes) !== 0) {
          throw new Error(
            `${app.id}: conflicting license/notice files for ${depName}${version ? `@${version}` : ''} '${entry.name}': ${existing.source ?? '<generated>'} vs ${entry.source ?? '<generated>'}`,
          );
        }
      }
    }

    const versionGroups = [...byVersion.values()].sort((left, right) => {
      if (left.isDirect !== right.isDirect) return left.isDirect ? -1 : 1;
      return (left.version ?? '').localeCompare(right.version ?? '');
    });
    const primaryVersion = versionGroups[0]?.version ?? null;

    for (let index = 0; index < versionGroups.length; index++) {
      const { version, entriesByName } = versionGroups[index];
      const entries = [...entriesByName.values()].sort((left, right) => left.name.localeCompare(right.name));

      let targetSubdir = subdir;
      if (index > 0) {
        let allIdenticalToPrimary = true;
        let hasByteConflict = false;
        for (const entry of entries) {
          const primaryEntry = staged.get(`licenses/${subdir}/${entry.name}`);
          if (!primaryEntry) {
            allIdenticalToPrimary = false;
            continue;
          }
          const [primaryBytes, candidateBytes] = await Promise.all([
            readStagedBytes(primaryEntry),
            readStagedBytes(entry),
          ]);
          if (Buffer.compare(primaryBytes, candidateBytes) !== 0) {
            allIdenticalToPrimary = false;
            hasByteConflict = true;
          }
        }
        if (allIdenticalToPrimary) continue;
        if (hasByteConflict && version && version !== primaryVersion) {
          targetSubdir = `${subdir}-${sanitizeVersionSegment(version)}`;
        }
      }

      for (const entry of entries) {
        const dest = `licenses/${targetSubdir}/${entry.name}`;
        if (entry.source) {
          await addFile(dest, entry.source);
        } else {
          await addGenerated(dest, entry.content);
        }
      }
    }
  }

  // 5. Script-staged browser runtimes (vendor-runtime-support -> @niivue/dcm2niix; ort-web -> onnxruntime-web).
  const scriptsText = JSON.stringify(appPkg?.scripts ?? {});
  const usesDcm2niixRuntime = scriptsText.includes('vendor-runtime-support')
    || Boolean(appPkg?.dependencies?.['@neurodesk/runtime-support']);
  if (usesDcm2niixRuntime) {
    const runtimeSupportPkg = join(root, 'packages', 'runtime-support', 'package.json');
    const dcm2niixDir = await resolveNpmPackageDir(root, runtimeSupportPkg, '@niivue/dcm2niix');
    const dcmFiles = dcm2niixDir ? await listTopLevelLicenseFiles(dcm2niixDir) : [];
    if (dcmFiles.length === 0) {
      throw new Error(`${app.id}: @niivue/dcm2niix runtime is used, but no LICENSE/NOTICES files were found`);
    }
    for (const { name, source } of dcmFiles) {
      await addFile(`licenses/niivue-dcm2niix/${name}`, source);
    }
  }
  const runtimeFamilies = app.app_scoped_runtime_families ?? [];
  if (runtimeFamilies.some((family) => family.startsWith('ort-web')) && !staged.has('licenses/onnxruntime-web/LICENSE')) {
    await addFile('licenses/onnxruntime-web/LICENSE', join(root, 'exes/node-cli/licenses/onnxruntime-LICENSE'));
  }

  // 6. Non-dependency vendored license texts inside app subdirectories.
  for (const [relativeSource, dest] of APP_EXTRA_VENDOR_FILES[app.id] ?? []) {
    await addFile(dest, join(root, relativeSource));
  }

  // 7. MIT fallback for detached bundles / release zips of MIT apps with no local LICENSE.
  if (!staged.has('LICENSE')) {
    if (app.license === 'MIT') {
      await addFile('LICENSE', join(root, 'LICENSE'));
    } else {
      throw new Error(`${app.id} (${app.license}): no LICENSE file resolved for non-MIT app`);
    }
  }

  // 8. Concrete commit-pinned corresponding-source pointer for copyleft apps.
  if (hasCopyleftLicense(app.license)) {
    await addGenerated(
      'CORRESPONDING-SOURCE.txt',
      buildCorrespondingSourceText({
        app,
        appPkg,
        buildCommit: resolveBuildCommit(root),
        workspaceDeps: reachedWorkspaceDeps,
        installedMeica,
      }),
    );
  }

  return [...staged.entries()]
    .map(([dest, entry]) => ({ dest, ...entry }))
    .sort((left, right) => left.dest.localeCompare(right.dest));
}

/**
 * Stages every resolved license, notice, and corresponding-source file for `app`
 * into `distDir`, refreshing staging-owned destinations unconditionally so cached
 * builds cannot retain stale notices.
 */
export async function stageAppLicenses({ repoRoot, app, distDir }) {
  const files = await resolveAppLicenseFiles({ repoRoot, app });
  for (const entry of files) {
    const target = join(distDir, entry.dest);
    await mkdir(dirname(target), { recursive: true });
    if (entry.source) {
      await copyFile(entry.source, target);
    } else {
      await writeFile(target, entry.content, 'utf8');
    }
  }
  return files;
}
