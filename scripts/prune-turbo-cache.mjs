#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

/**
 * Remove stale Turborepo cache artifacts whose task hash is not in `activeHashes`.
 * Turbo v2 writes `<hash>.tar.zst`, `<hash>-meta.json`, and `<hash>-manifest.json`.
 */
export function pruneTurboCacheDirectory(cacheDir, activeHashes) {
  if (!existsSync(cacheDir)) return { kept: 0, removed: 0, keptBytes: 0, removedBytes: 0 };
  let kept = 0;
  let removed = 0;
  let keptBytes = 0;
  let removedBytes = 0;
  for (const entry of readdirSync(cacheDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const match = /^([0-9a-f]+)(?:-(?:meta|manifest)\.json|\.tar(?:\.\w+)?)$/i.exec(entry.name);
    if (!match) continue;
    const full = join(cacheDir, entry.name);
    const size = statSync(full).size;
    if (activeHashes.has(match[1])) {
      kept += 1;
      keptBytes += size;
    } else {
      rmSync(full, { force: true });
      removed += 1;
      removedBytes += size;
    }
  }
  return { kept, removed, keptBytes, removedBytes };
}

export function activeBuildHashes(root = repoRoot, { composite = true } = {}) {
  const env = { ...process.env };
  if (composite) env.WEBAPPS_COMPOSITE_BUILD = '1';
  else delete env.WEBAPPS_COMPOSITE_BUILD;
  const stdout = execFileSync(
    'pnpm',
    ['exec', 'turbo', 'run', 'build', '--filter=./apps/*', '--filter=./site/easter-eggs/*', '--dry=json'],
    { cwd: root, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const parsed = JSON.parse(stdout);
  const tasks = Array.isArray(parsed?.tasks) ? parsed.tasks : [];
  const hashes = new Set(tasks.map(task => task?.hash).filter(Boolean));
  if (hashes.size === 0) throw new Error('turbo --dry=json returned no task hashes');
  return hashes;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  if (process.env.SKIP_TURBO_PRUNE === '1') {
    console.log('Skipping Turborepo cache prune (SKIP_TURBO_PRUNE=1)');
    process.exit(0);
  }
  if (process.env.PRUNE_ONLY_IF_SAVING === '1' && (process.env.GITHUB_REF !== 'refs/heads/main' || process.env.CACHE_HIT === 'true')) {
    console.log('Skipping Turborepo cache prune (cache will not be saved on this run)');
    process.exit(0);
  }
  const cacheDir = join(repoRoot, '.turbo', 'cache');
  if (!existsSync(cacheDir)) {
    console.log('No .turbo/cache directory to prune.');
    process.exit(0);
  }
  try {
    const active = activeBuildHashes(repoRoot);
    const result = pruneTurboCacheDirectory(cacheDir, active);
    const mb = bytes => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    console.log(`Pruned .turbo/cache: kept ${result.kept} files (${mb(result.keptBytes)}), removed ${result.removed} stale files (${mb(result.removedBytes)}) across ${active.size} active tasks.`);
  } catch (error) {
    if (process.env.PRUNE_BEST_EFFORT === '1') {
      console.log(`::warning title=Turborepo cache prune skipped::${error?.message ?? error}`);
      process.exit(0);
    }
    throw error;
  }
}
