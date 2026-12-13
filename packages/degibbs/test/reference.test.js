import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pinnedFile, sha256 } from "../validation/reference.mjs";

const URL_FIXTURE = "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/abc123def456/degibbs/examples/sample.nii.gz";

test("pinnedFile retries transient HTTP 503 responses and caches verified bytes", async (t) => {
  const cacheDir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), "degibbs-ref-test-"));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const payload = Buffer.from("degibbs pinned fixture payload");
  const file = { name: "sample.nii.gz", url: URL_FIXTURE, sha256: sha256(payload) };

  let calls = 0;
  const stubFetch = async () => {
    calls += 1;
    if (calls === 1) return new Response("Service Unavailable", { status: 503 });
    return new Response(payload, { status: 200 });
  };

  const saved = await pinnedFile(file, { cacheDir, fetch: stubFetch, baseDelay: 0, maxDelay: 0 });
  assert.equal(calls, 2);
  assert.deepEqual(await readFile(saved), payload);

  const cached = await pinnedFile(file, {
    cacheDir,
    fetch: async () => {
      throw new Error("should not fetch when cached bytes match sha256");
    },
  });
  assert.equal(cached, saved);
});

test("pinnedFile rejects bytes that do not match the pinned sha256", async (t) => {
  const cacheDir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), "degibbs-ref-test-"));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const file = { name: "sample.nii.gz", url: URL_FIXTURE, sha256: "0".repeat(64) };

  await assert.rejects(
    () => pinnedFile(file, { cacheDir, fetch: async () => new Response("wrong bytes", { status: 200 }), baseDelay: 0, maxDelay: 0 }),
    /SHA-256 differs/,
  );
});
