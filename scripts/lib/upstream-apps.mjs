import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export function upstreamAppPrefixes(cwd) {
  const appsDir = join(cwd, 'apps');
  const prefixes = new Set();
  if (!existsSync(appsDir)) return prefixes;
  for (const entry of readdirSync(appsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (existsSync(join(appsDir, entry.name, 'upstream.json'))) {
      prefixes.add(`apps/${entry.name}/`);
    }
  }
  return prefixes;
}
