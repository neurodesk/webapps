#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoRoot } from './lib/apps-registry.mjs';
import { localAppDependencyDirs, pathGlob } from './lib/workflow-gate.mjs';

const WORKSPACE_MANIFEST = /^apps\/[^/]+\/package\.(?:json|json5|yaml)$/;

// Removes every file under `apps/` except workspace manifests (apps/*/package.json),
// local file:/link: dependency directories from pnpm-lock.yaml, and the declared
// allowed patterns. Used inside node-cli-portable.yml as a runtime proof that
// portable packages never read undeclared app files.
export async function isolatePortableApps(root, allowedPatterns) {
  const patterns = allowedPatterns.map((entry) => entry.trim()).filter(Boolean);
  if (!patterns.length) {
    throw new Error('isolatePortableApps requires at least one declared allowed pattern');
  }
  const globs = patterns.map(pathGlob);
  const localDirs = localAppDependencyDirs(root) ?? [];
  const keep = (rel) => WORKSPACE_MANIFEST.test(rel)
    || localDirs.some((dir) => rel === dir || rel.startsWith(`${dir}/`))
    || globs.some((glob) => glob.test(rel));
  const appsDir = join(root, 'apps');
  let removed = 0;
  const walk = async (dir) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue;
        await walk(full);
      } else {
        const rel = relative(root, full).split('\\').join('/');
        if (!keep(rel)) {
          await rm(full, { force: true });
          removed += 1;
        }
      }
    }
  };
  await walk(appsDir);
  return { removed, allowed: patterns, localDeps: localDirs };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const raw = process.env.ALLOWED_APP_PATHS || '';
  const patterns = raw.split('\n').map((line) => line.trim()).filter(Boolean);
  const { removed, allowed, localDeps } = await isolatePortableApps(resolve(repoRoot), patterns);
  console.log(`Isolated portable apps/: removed ${removed} undeclared files; kept workspace manifests, ${localDeps.length} local dependency dir(s), and ${allowed.length} declared path(s).`);
}
