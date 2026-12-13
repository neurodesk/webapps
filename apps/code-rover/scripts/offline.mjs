import { readFile, readdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, extname } from 'node:path';

const sha = body => createHash('sha256').update(body).digest('hex');
const types = {
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html',
  '.wasm': 'application/wasm', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.png': 'image/png',
};

export async function stageOffline(root, dist) {
  // Use the current Vite inventory, excluding stale hashed files from prior builds.
  const paths = new Set(['sciget-icon.svg', 'analytics.js']);
  for (const f of await readdir(dist, { recursive: true, withFileTypes: true })) {
    if (!f.isFile() || ['coi-serviceworker.js', '_headers'].includes(f.name)) continue;
    paths.add(join(f.parentPath, f.name).slice(dist.length + 1).replaceAll('\\', '/'));
  }
  const files = {};
  for (const path of [...paths].sort()) {
    const body = await readFile(join(root, path));
    files[path === 'index.html' ? '/' : '/' + path] = {
      hash: sha(body), bytes: body.length, mime: types[extname(path)] || 'application/octet-stream',
    };
  }
  const file = join(root, 'coi-serviceworker.js');
  const source = await readFile(file, 'utf8');
  const fn = await readFile(new URL('./offline-worker.js', import.meta.url), 'utf8');
  const manifest = JSON.stringify(files);
  const anchor = 'self.addEventListener("fetch", function (event) {';
  const fetcher = 'respondToRequest(isolatedRequest, event)';
  if (!source.includes(anchor) || !source.includes(fetcher)) throw new Error('Isolation worker has changed');
  const instrumented = source.replace(anchor, () =>
    fn + '\nconst practiceRequest = practiceCache(' + manifest + ', "' + sha(manifest) + '");\n' + anchor)
    .replace(fetcher, 'practiceRequest(isolatedRequest, () => ' + fetcher + ')');
  await writeFile(file, instrumented);
}
