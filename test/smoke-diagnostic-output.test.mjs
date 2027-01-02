import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { diagnosticLines, failureSnapshot, terminateProcessTree } from '../scripts/desktop/smoke-diagnostics.mjs';
import { isTransientDesktopFailure } from '../scripts/desktop/smoke-timeouts.mjs';

test('diagnostic framing preserves fragmented and coalesced lines but removes extra fields', () => {
  const records = [];
  const consume = diagnosticLines(record => records.push(record));
  const safe = { time: '2026-11-04T00:00:00.000Z', diagnostic: 'offline-server', event: 'stream-error', code: 'EIO' };
  const line = JSON.stringify({ ...safe, privatePath: '/secret', url: '?token=secret' });
  consume(line.slice(0, 20)); consume(line.slice(20) + '\n' + line + '\n');
  assert.deepEqual(records, [safe, safe]);
  consume('{"diagnostic":"offline-server","event":"secret"}\n');
  assert.equal(records.length, 2);
});

test('oversized or incomplete records never leak and the next line still parses', () => {
  const records = [];
  const consume = diagnosticLines(record => records.push(record));
  consume('x'.repeat(9000)); consume('\n');
  consume('{"time":"2026-11-04T00:00:00.000Z","diagnostic":"offline-server","event":"close"}\n');
  assert.equal(records.length, 1);
});

test('unresponsive or rejected evaluation cannot block failure recording', async () => {
  assert.equal(await failureSnapshot(() => new Promise(() => {}), 10), undefined);
  assert.equal(await failureSnapshot(() => Promise.reject(new Error('closed')), 10), undefined);
  assert.deepEqual(await failureSnapshot(() => ({ listening: true })), { listening: true });
});

 test('HTTP parser error codes survive filtering without arbitrary text', () => {
 const records = [];
 const consume = diagnosticLines(record => records.push(record));
 for (const code of ['HPE_INVALID_METHOD', 'ECONNRESET', 'private path']) consume(JSON.stringify({ time: '2026-11-04T00:00:00.000Z', diagnostic: 'offline-server', event: 'clientError', code }) + '\n');
 assert.deepEqual(records.map(record => record.code), ['HPE_INVALID_METHOD', 'ECONNRESET', undefined]);
 });

test('terminateProcessTree runs taskkill /T /F before child.kill on Windows and kills process group on POSIX', () => {
  const order = [];
  terminateProcessTree(
    { pid: 4242, kill(signal) { order.push(['kill', signal]); } },
    {
      platform: 'win32',
      execFileSyncImpl(command, args, options) {
        order.push(['exec', command, args, options.windowsHide]);
      },
    },
  );
  assert.deepEqual(order, [
    ['exec', 'taskkill', ['/PID', '4242', '/T', '/F'], true],
    ['kill', 'SIGKILL'],
  ]);

  const fallbackOrder = [];
  terminateProcessTree(
    { pid: 4242, kill(signal) { fallbackOrder.push(['kill', signal]); } },
    {
      platform: 'win32',
      execFileSyncImpl() { throw new Error('already exited'); },
    },
  );
  assert.deepEqual(fallbackOrder, [['kill', 'SIGKILL']]);

  const posixOrder = [];
  terminateProcessTree(
    { pid: 9001, kill(signal) { posixOrder.push(['child', signal]); } },
    {
      platform: 'linux',
      killImpl(pid, signal) { posixOrder.push(['group', pid, signal]); },
    },
  );
  assert.deepEqual(posixOrder, [
    ['group', -9001, 'SIGKILL'],
    ['child', 'SIGKILL'],
  ]);
});

test('terminateProcessTree tears down a live parent and grandchild holding an inherited pipe', async () => {
  const parentScript = `
    const { spawn } = require('node:child_process');
    const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
    process.stdout.write('GRAND:' + grand.pid + '\\n');
    setInterval(() => {}, 60000);
  `;
  const parent = spawn(process.execPath, ['-e', parentScript], {
    stdio: ['ignore', 'pipe', 'ignore'],
    detached: process.platform !== 'win32',
  });
  let grandchildPid = null;
  try {
    let output = '';
    grandchildPid = await new Promise((resolvePid, rejectPid) => {
      const timer = setTimeout(() => rejectPid(new Error('timed out waiting for grandchild pid')), 10000);
      parent.stdout.on('data', chunk => {
        output += String(chunk);
        const match = /GRAND:(\d+)/.exec(output);
        if (match) {
          clearTimeout(timer);
          resolvePid(Number(match[1]));
        }
      });
      parent.once('exit', () => {
        clearTimeout(timer);
        rejectPid(new Error('parent exited before spawning grandchild'));
      });
    });

    const pipeClosed = new Promise((resolveClose, rejectClose) => {
      const timer = setTimeout(() => rejectClose(new Error('inherited stdout pipe stayed open after terminateProcessTree')), 10000);
      parent.stdout.once('close', () => { clearTimeout(timer); resolveClose(); });
    });

    terminateProcessTree(parent);
    await pipeClosed;

    let grandchildAlive = true;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise(resolveWait => setTimeout(resolveWait, 100));
      } catch {
        grandchildAlive = false;
        break;
      }
    }
    assert.equal(grandchildAlive, false, `grandchild process ${grandchildPid} must not remain orphaned`);
  } finally {
    terminateProcessTree(parent);
    if (grandchildPid) {
      try { process.kill(grandchildPid, 'SIGKILL'); } catch { /* already exited */ }
    }
  }
});

test('desktop smoke suppresses modal error dialogs, detects chrome-error pages transiently, and exits cleanly', async () => {
  const root = resolve(import.meta.dirname, '..');
  const mainSource = await readFile(resolve(root, 'packages/desktop/src/main.js'), 'utf8');
  const smokeSource = await readFile(resolve(root, 'scripts/desktop/smoke.mjs'), 'utf8');
  assert.match(mainSource, /NEURODESK_NO_ERROR_DIALOG !== '1'[\s\S]{0,80}dialog\.showErrorBox/);
  assert.match(smokeSource, /NEURODESK_NO_ERROR_DIALOG:\s*'1'/);
  assert.match(smokeSource, /terminateProcessTree\(/);
  assert.doesNotMatch(smokeSource, /\.kill\(['"]SIGKILL['"]\)/);
  assert.match(smokeSource, /page\.url\(\)\.startsWith\('chrome-error:\/\/'\)/);
  assert.match(smokeSource, /process\.exit\(exitCode\)/);
  assert.equal(
    isTransientDesktopFailure(new Error('net::ERR_FAILED: renderer loaded error page (chrome-error://chromewebdata/)')),
    true,
  );
});
