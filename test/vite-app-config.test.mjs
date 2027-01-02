import assert from 'node:assert/strict';
import test from 'node:test';

test('neurodeskViteConfig applies shared defaults, infers appId from caller path, and wires coiServiceWorker', async () => {
  const standard = await (await import('../apps/achilles-explorer/vite.config.js')).default;
  assert.equal(standard.base, '/achilles-explorer/');
  assert.equal(standard.build.target, 'es2022');
  assert.equal(standard.build.outDir, 'dist');
  assert.equal(standard.build.assetsInlineLimit, 0);
  assert.equal(standard.server.host, '127.0.0.1');
  assert.equal(standard.preview.host, '127.0.0.1');

  const esnext = await (await import('../apps/brkraw/vite.config.js')).default;
  assert.equal(esnext.base, '/brkraw/');
  assert.equal(esnext.build.target, 'esnext');
  assert.equal(esnext.build.outDir, 'dist');
  assert.equal(esnext.build.assetsInlineLimit, 0);

  for (const app of ['fireants', 'lcmodel', 'ants', 'syncro']) {
    const config = await (await import(`../apps/${app}/vite.config.js`)).default;
    assert.ok(config.plugins.some(plugin => plugin.name === 'neurodesk-isolation-fallback'), `${app} auto-enables isolationFallback`);
  }
});
