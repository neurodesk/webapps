import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { createServer } from "vite";

test("basis inflation preserves text and rejects damaged or oversized gzip data", async t => {
  // Resolve the worker's WASM ?url import without starting an HTTP server or loading the model.
  const vite = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  t.after(() => vite.close());
  globalThis.self = {};
  t.after(() => delete globalThis.self);
  const { gunzipText } = await vite.ssrLoadModule("/src/lcmodel-worker.js");
  const basis = " $BASIS\n METABO = 'NAA',\n ISHIFT = 0 $END\n";
  const bytes = gzipSync(basis);
  assert.equal(await gunzipText(bytes), basis);
  await assert.rejects(gunzipText(bytes.subarray(0, -2)), /basis set.*download/i);
  await assert.rejects(gunzipText(gzipSync(Buffer.alloc(8 * 1024 * 1024 + 1))), /basis set.*8 MiB/i);
});
