// Offline tests for @neurodesk/dermvit CLI, locking, self-check, and manifest sync.
// Raster decoding edge cases are covered directly by packages/dermatology-core/test/raster.test.js.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { encode as encodePng } from "fast-png";
import {
  SHARED_OUTPUT_LOCK,
  checkInstallation,
  classifyFile,
  downloadModels,
  publishOutputs,
  reserveOutputDir,
  resolveThreads,
} from "../src/node.js";

const BIN = fileURLToPath(new URL("../bin/dermvit.js", import.meta.url));

test("package model.manifest.json stays identical to models/dermvit.manifest.json", async () => {
  const pkgManifest = await readFile(new URL("../model.manifest.json", import.meta.url), "utf8");
  const repoManifest = await readFile(new URL("../../../models/dermvit.manifest.json", import.meta.url), "utf8");
  assert.equal(pkgManifest, repoManifest);
});

test("reserveOutputDir uses shared .neurodesk-cli.lock and publishOutputs cleans partials and preserves dangling symlinks", async () => {
  const work = await mkdtemp(join(tmpdir(), "dermvit-lock-"));
  try {
    const outDir = join(work, "fresh-out");
    const first = await reserveOutputDir(outDir, { overwrite: false, tool: "dermvit" });
    assert.equal(first.lockPath, join(outDir, SHARED_OUTPUT_LOCK));
    await assert.rejects(
      () => reserveOutputDir(outDir, { overwrite: true, tool: "dermoscope" }),
      /\.neurodesk-cli\.lock/,
    );
    // Lock file must still exist after rejected second contender
    await stat(first.lockPath);
    await first.release({ removeIfEmpty: true });
    // Newly created empty dir should be cleaned up on abort
    await assert.rejects(() => stat(outDir), { code: "ENOENT" });

    // Failed writeFile cleanup: partial created before EFBIG must be deleted
    const stageDir = join(work, "stage-fail");
    await mkdir(stageDir);
    let callCount = 0;
    await assert.rejects(
      () =>
        publishOutputs(
          stageDir,
          [
            { name: "first.txt", bytes: Buffer.from("ok") },
            { name: "second.txt", bytes: Buffer.from("boom") },
          ],
          {
            overwrite: true,
            writeFileImpl: async (p, data, opts) => {
              callCount += 1;
              await writeFile(p, data, opts);
              if (callCount === 2) {
                const err = new Error("simulated EFBIG during write");
                err.code = "EFBIG";
                throw err;
              }
            },
          },
        ),
      /EFBIG/,
    );
    assert.deepEqual(await readdir(stageDir), []);

    // Rollback test: existing file AND pre-existing dangling symlink are both preserved on mid-commit failure
    const txDir = join(work, "tx");
    await mkdir(txDir);
    await writeFile(join(txDir, "a.txt"), "original-a");
    const danglingTarget = resolve("/nonexistent-neurodesk-target");
    await symlink(danglingTarget, join(txDir, "dangling.txt"));
    await mkdir(join(txDir, "b.txt"));
    await assert.rejects(() =>
      publishOutputs(
        txDir,
        [
          { name: "a.txt", bytes: Buffer.from("new-a") },
          { name: "dangling.txt", bytes: Buffer.from("new-dangling") },
          { name: "c.txt", bytes: Buffer.from("new-c") },
          { name: "b.txt", bytes: Buffer.from("new-b") },
        ],
        { overwrite: true },
      ),
    );
    assert.equal(await readFile(join(txDir, "a.txt"), "utf8"), "original-a");
    assert.equal((await lstat(join(txDir, "dangling.txt"))).isSymbolicLink(), true);
    assert.equal(resolve(await readlink(join(txDir, "dangling.txt"))), danglingTarget);
    const entries = await readdir(txDir);
    assert.deepEqual(entries.sort(), ["a.txt", "b.txt", "dangling.txt"]);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("checkInstallation executes ONNX Runtime CPU identity graph offline", async () => {
  const report = await checkInstallation();
  assert.equal(report.ok, true);
  assert.equal(report.executable, process.execPath);
  assert.equal(report.node, process.version);
  assert.equal(report.executionProvider, "cpu");
  assert.match(report.onnxRuntime, /^\d+\.\d+\.\d+/);
});

test("offline mode rejects missing or corrupted cached models and cleans up created output dir", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dermvit-offline-"));
  try {
    await assert.rejects(
      () => downloadModels({ cacheDir: dir, offline: true }),
      /missing from the offline model directory/,
    );
    await writeFile(join(dir, "model_quantized.onnx"), Buffer.from("corrupt"));
    await assert.rejects(
      () => downloadModels({ cacheDir: dir, offline: true }),
      /failed checksum verification/,
    );
    const pngPath = join(dir, "sample.png");
    const missingOut = join(dir, "out");
    await writeFile(pngPath, encodePng({ width: 4, height: 4, channels: 4, depth: 8, data: new Uint8Array(64).fill(180) }));
    await assert.rejects(
      () => classifyFile({ input: pngPath, outputDir: missingOut, cacheDir: dir, offline: true }),
      /failed checksum verification/,
    );
    await assert.rejects(() => stat(missingOut), { code: "ENOENT" });

    // self-check --cache-dir DIR must verify models in DIR offline
    const badCheck = spawnSync(process.execPath, [BIN, "self-check", "--cache-dir", dir], { encoding: "utf8" });
    assert.notEqual(badCheck.status, 0);
    assert.match(badCheck.stderr, /failed checksum verification/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI --help, self-check, per-subcommand option validation, and empty flag rejection", () => {
  const help = spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: dermvit INPUT OUTPUT_DIR/);

  const selfCheck = spawnSync(process.execPath, [BIN, "self-check"], { encoding: "utf8" });
  assert.equal(selfCheck.status, 0, selfCheck.stderr);
  const parsed = JSON.parse(selfCheck.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.executable, process.execPath);

  const badSelfFlag = spawnSync(process.execPath, [BIN, "self-check", "--saliency"], { encoding: "utf8" });
  assert.notEqual(badSelfFlag.status, 0);
  assert.match(badSelfFlag.stderr, /--saliency is not valid with self-check/);

  const emptyCache = spawnSync(process.execPath, [BIN, "self-check", "--cache-dir="], { encoding: "utf8" });
  assert.notEqual(emptyCache.status, 0);
  assert.match(emptyCache.stderr, /--cache-dir requires a non-empty value/);

  const badDlFlag = spawnSync(process.execPath, [BIN, "download-models", "--color-constancy"], { encoding: "utf8" });
  assert.notEqual(badDlFlag.status, 0);
  assert.match(badDlFlag.stderr, /--color-constancy is not valid with download-models/);

  const emptyThreads = spawnSync(process.execPath, [BIN, "a.png", "out", "--threads="], { encoding: "utf8" });
  assert.notEqual(emptyThreads.status, 0);
  assert.match(emptyThreads.stderr, /--threads requires a non-empty value/);

  assert.equal(resolveThreads("2"), 2);
  assert.throws(() => resolveThreads("0"), /positive integer/);
  assert.throws(() => resolveThreads("abc"), /positive integer/);
  assert.throws(() => resolveThreads(""), /positive integer/);
});
