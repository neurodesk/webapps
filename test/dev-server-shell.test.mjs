import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { repoRoot } from '../scripts/lib/apps-registry.mjs';

async function startDevServer(args) {
  const child = spawn(process.execPath, [join(repoRoot, 'scripts', 'dev-server.mjs'), ...args], { cwd: join(repoRoot, 'apps', 'musclemap'), stdio: 'ignore' });
  const port = args[args.indexOf('--port') + 1];
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await fetch(`http://127.0.0.1:${port}/`);
      return { child, origin: `http://127.0.0.1:${port}` };
    } catch {
      await sleep(100);
    }
  }
  child.kill();
  throw new Error('dev server did not start');
}

async function servedAddress(t, port, args = []) {
  const child = spawn(process.execPath, [join(repoRoot, 'scripts', 'dev-server.mjs'), '--dir', 'web', '--port', String(port), ...args], { cwd: join(repoRoot, 'apps', 'musclemap'), stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(async () => { child.kill(); await rm(join(repoRoot, 'apps', 'musclemap', 'web', `.dev-server-${port}.pid`), { force: true }); });
  for await (const line of createInterface({ input: child.stdout })) {
    if (line.startsWith('Serving at: ')) return line.slice('Serving at: '.length);
  }
  throw new Error('dev server stopped before printing its address');
}

test('dev-server --app serves the page with the shared shell and no analytics', async (t) => {
  const { child, origin } = await startDevServer(['--dir', 'web', '--app', 'musclemap', '--port', '8793']);
  t.after(async () => { child.kill(); await rm(join(repoRoot, 'apps', 'musclemap', 'web', `.dev-server-${new URL(origin).port}.pid`), { force: true }); });
  const html = await (await fetch(`${origin}/`)).text();
  assert.match(html, /data-neurodesk-app="musclemap"/);
  assert.match(html, /data-neurodesk-app-information>[^<]*10\.1038\/s41592-023-02145-x/);
  assert.match(html, /src="\.\/app-shell\.js"/);
  assert.equal((await fetch(`${origin}/app-shell.js`)).status, 200);
  assert.equal((await fetch(`${origin}/shell-adapters/static-html.js`)).status, 200);
  assert.equal(await (await fetch(`${origin}/analytics.js`)).text(), 'export function initAnalytics() {}\n');
  assert.equal((await fetch(`${origin}/standalone.json`)).status, 200);
  for (const name of ['core/dom.js', 'ui/renderInfoDialog.js', 'ui/renderStandalone.js', 'ui/renderComputeServer.js', 'styles/imaging-workspace.css', 'styles/base.css']) {
    assert.equal((await fetch(`${origin}/shell-adapters/components/${name}`)).status, 200, name);
  }
});

test('dev-server listens on this machine only unless --host says otherwise', async (t) => {
  // The printed address is the one the server is bound to, so this needs no second network address.
  assert.equal(await servedAddress(t, 8795), 'http://localhost:8795');
  assert.equal(await servedAddress(t, 8796, ['--host', '0.0.0.0']), 'http://0.0.0.0:8796');
});

test('dev-server without --app serves the page unthemed', async (t) => {
  const { child, origin } = await startDevServer(['--dir', 'web', '--port', '8794']);
  t.after(async () => { child.kill(); await rm(join(repoRoot, 'apps', 'musclemap', 'web', `.dev-server-${new URL(origin).port}.pid`), { force: true }); });
  const html = await (await fetch(`${origin}/`)).text();
  assert.doesNotMatch(html, /data-neurodesk-app-information/);
  assert.equal((await fetch(`${origin}/app-shell.js`)).status, 404);
});
