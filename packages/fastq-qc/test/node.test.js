import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { generateSyntheticFastq } from "@neurodesk/genomics-core/fixtures";
import { checkInstallation, parseCliOptions, runFastqQc } from "../src/node.js";

const BIN = fileURLToPath(new URL("../bin/fastq-qc.js", import.meta.url));

test("checkInstallation verifies synthetic FASTQ phantom offline", async () => {
  const info = await checkInstallation();
  assert.equal(info.ok, true);
  assert.equal(info.phantom.totalReads, 24);
  assert.equal(info.phantom.phredOffset, 33);
});

test("parseCliOptions validates flags strictly", () => {
  assert.deepEqual(parseCliOptions({}), { maxReads: 250_000, phredOffset: "auto" });
  assert.deepEqual(parseCliOptions({ "max-reads": "500", phred: "33", offline: true }), { maxReads: 500, phredOffset: 33 });
  assert.throws(() => parseCliOptions({ phred: "42" }), /must be one of/);
  assert.throws(() => parseCliOptions({ "max-reads": "0" }), />= 1/);
  assert.throws(() => parseCliOptions({ unknown: true }), /Unknown option/);
});

test("runFastqQc processes .fastq.gz and writes JSON + per-base TSV atomically", async () => {
  const work = await mkdtemp(join(tmpdir(), "fastq-qc-test-"));
  try {
    const { gzipped } = generateSyntheticFastq({ readCount: 40, readLength: 60 });
    const fqPath = join(work, "sample.fastq.gz");
    await writeFile(fqPath, gzipped);
    const outDir = join(work, "out");
    const res = await runFastqQc({ input: fqPath, outputDir: outDir, options: { offline: true } });
    assert.deepEqual(res.files, ["sample_fastq_qc.json", "sample_per_base_qc.tsv"]);
    assert.equal(res.summary.totalReads, 40);
    assert.equal(res.summary.totalBases, 2400);
    assert.equal(typeof res.summary.phredAmbiguous, "boolean");
    assert.equal(res.summary.maxReadsLimit, 250_000);
    assert.ok(Array.isArray(res.summary.warnings));
    assert.ok(Array.isArray(res.summary.modules) && res.summary.modules.length > 0);
    assert.ok(Array.isArray(res.summary.adapters));
    const tsv = await readFile(join(outDir, "sample_per_base_qc.tsv"), "utf8");
    assert.equal(tsv.trim().split("\n").length, 61);
    await assert.rejects(() => runFastqQc({ input: fqPath, outputDir: outDir }), /not empty/);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("CLI bin handles --help, self-check, and rejects invalid arguments", () => {
  const help = spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: fastq-qc/);
  const self = spawnSync(process.execPath, [BIN, "self-check"], { encoding: "utf8" });
  assert.equal(self.status, 0);
  assert.equal(JSON.parse(self.stdout).ok, true);
  const bad = spawnSync(process.execPath, [BIN, "self-check", "--offline"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not valid for self-check/);
});
