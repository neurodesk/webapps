import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Generated, vendored, and cache directories skipped when scanning repository trees. */
export const BASE_SKIP_DIRECTORIES = Object.freeze(new Set([
  '.git',
  '.tmp_model_env',
  '.turbo',
  'coverage',
  'dist',
  'dist-sites',
  'node_modules',
  'test-results',
  'vendor',
]));

/** Build a directory skip-set extending `BASE_SKIP_DIRECTORIES` with caller-specific exclusions. */
export function skipDirectories(...extra) {
  return new Set([...BASE_SKIP_DIRECTORIES, ...extra]);
}

/** Recursively collect file paths under `directory`, pruning skipped directories before descent. */
export async function collectFiles(directory, { extensions, skipDirs = BASE_SKIP_DIRECTORIES } = {}) {
  const allowed = extensions ? new Set(extensions) : null;
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      files.push(...await collectFiles(join(directory, entry.name), { extensions: allowed, skipDirs }));
    } else if (!allowed || allowed.has(extname(entry.name))) {
      files.push(join(directory, entry.name));
    }
  }
  return files;
}

function lsFilesArgs(paths, includeUntracked) {
  const args = ['ls-files', '-z'];
  if (includeUntracked) args.push('--cached', '--others', '--exclude-standard');
  if (paths.length) args.push('--', ...paths);
  return args;
}

/** List tracked (and optionally untracked, non-ignored) repository paths synchronously via `git ls-files -z`. */
export function listGitFiles(root, { paths = [], includeUntracked = false, existingOnly = false, maxBuffer = 64 * 1024 * 1024 } = {}) {
  const stdout = execFileSync('git', lsFilesArgs(paths, includeUntracked), {
    cwd: root,
    encoding: 'utf8',
    maxBuffer,
  });
  const files = stdout.split('\0').filter(Boolean);
  return existingOnly ? files.filter((file) => existsSync(join(root, file))) : files;
}

/** List tracked (and optionally untracked, non-ignored) repository paths asynchronously via `git ls-files -z`. */
export async function listGitFilesAsync(root, { paths = [], includeUntracked = false, maxBuffer = 64 * 1024 * 1024 } = {}) {
  const { stdout } = await execFileAsync('git', lsFilesArgs(paths, includeUntracked), {
    cwd: root,
    encoding: 'utf8',
    maxBuffer,
  });
  return stdout.split('\0').filter(Boolean);
}
