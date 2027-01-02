#!/usr/bin/env node
// Declarative runtime asset stager for apps that fetch WASM/model files by URL
// from public/ (so Vite never bundles them). Each app declares its copies under
// `neurodeskWebapp.stageAssets` in its `package.json`:
//
//   - Relative directory or file list:
//     { "from": "../../packages/<pkg>/wasm", "to": "public/<dir>", "files": ["module.mjs", "module.wasm"] }
//   - Package root/subpath directory or file list:
//     { "package": "@brainchop/core", "from": "dist", "to": "public/brainchop", "files": [...], "rootFiles": ["LICENSE"] }
//   - Resolved package file parent directory:
//     { "package": "@niivue/niimath", "resolve": "niimath.js", "to": "public/niimath", "files": ["niimath.js", "niimath.wasm"] }
//   - Versioned target (<to>/<package.version>/ with stale sibling cleanup):
//     { "package": "@brainchop/core", "from": "dist", "to": "public/brainchop", "versioned": true, "files": [...] }
//   - Optional `clean` (override directory removed before copy), `remove` (paths removed after copy),
//     and `missingHint` (error message appended on ENOENT).
import { realpathSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

async function resolveEntrySource(appDir, entry) {
  if (entry.package) {
    const require = createRequire(join(appDir, 'package.json'));
    if (entry.resolve) {
      const resolvedDir = dirname(require.resolve(`${entry.package}/${entry.resolve}`));
      return { packageDir: resolvedDir, sourceDir: entry.from ? join(resolvedDir, entry.from) : resolvedDir, version: null };
    }
    const pkgJsonPath = require.resolve(`${entry.package}/package.json`);
    const packageDir = dirname(pkgJsonPath);
    const { version } = JSON.parse(await readFile(pkgJsonPath, 'utf8'));
    const sourceDir = entry.from ? join(packageDir, entry.from) : packageDir;
    return { packageDir, sourceDir, version };
  }
  if (!entry.from) throw new Error(`stageAssets entry for ${entry.to} must specify "from" or "package".`);
  return { packageDir: null, sourceDir: resolve(appDir, entry.from), version: null };
}

async function copyFileList(sourceDir, targetDir, files) {
  for (const name of files) {
    const dest = join(targetDir, name);
    await mkdir(dirname(dest), { recursive: true });
    await cp(join(sourceDir, name), dest);
  }
}

export async function stageAppAssets(appDirInput = process.cwd()) {
  const appDir = appDirInput instanceof URL ? fileURLToPath(appDirInput) : resolve(appDirInput);
  const manifest = JSON.parse(await readFile(join(appDir, 'package.json'), 'utf8'));
  const entries = manifest.neurodeskWebapp?.stageAssets;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error(`${join(appDir, 'package.json')} has no neurodeskWebapp.stageAssets entries.`);
  }

  for (const entry of entries) {
    if (!entry.to) throw new Error(`${join(appDir, 'package.json')}: stageAssets entry is missing "to".`);
    const { packageDir, sourceDir, version } = await resolveEntrySource(appDir, entry);
    const baseTarget = resolve(appDir, entry.to);
    let targetDir = baseTarget;

    if (entry.versioned) {
      if (!version) throw new Error(`${entry.to}: "versioned" requires a "package" with a version in package.json.`);
      targetDir = join(baseTarget, version);
      await mkdir(targetDir, { recursive: true });
      for (const existing of await readdir(baseTarget)) {
        if (existing !== version) {
          await rm(join(baseTarget, existing), { recursive: true, force: true });
        }
      }
    } else if (entry.clean !== false) {
      const cleanDir = typeof entry.clean === 'string' ? resolve(appDir, entry.clean) : baseTarget;
      await rm(cleanDir, { recursive: true, force: true });
      await mkdir(targetDir, { recursive: true });
    } else {
      await mkdir(targetDir, { recursive: true });
    }

    try {
      if (Array.isArray(entry.files)) {
        await copyFileList(sourceDir, targetDir, entry.files);
      } else {
        await cp(sourceDir, targetDir, { recursive: true });
      }
      if (Array.isArray(entry.rootFiles)) {
        if (!packageDir) throw new Error(`${entry.to}: "rootFiles" requires "package".`);
        await copyFileList(packageDir, targetDir, entry.rootFiles);
      }
    } catch (error) {
      if (error?.code === 'ENOENT' && entry.missingHint) {
        throw new Error(`${sourceDir} is missing: ${entry.missingHint}`);
      }
      throw error;
    }

    for (const rel of entry.remove ?? []) {
      await rm(join(targetDir, rel), { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  await stageAppAssets(process.argv[2] ?? process.cwd());
}
