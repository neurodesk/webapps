import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { generateSyntheticBamCoverage } from "@neurodesk/genomics-core/fixtures-wave3";
import { checkInstallation, parseCliOptions, runCoverageQc } from "../src/node.js";

const BIN = fileURLToPath(new URL("../bin/coverage-qc.js", import.meta.url));

test("checkInstallation verifies synthetic BAM+BAI+BED phantom offline", async () => {
  const info = await checkInstallation();
  assert.equal(info.ok, true);
  assert.equal(info.phantom.targetCount, 3);
  assert.equal(info.phantom.usedBaiTargetedScan, true);
});

test("parseCliOptions validates flags strictly", () => {
  assert.equal(parseCliOptions({ "min-mapq": "20", "target-depth": "30", "include-duplicates": true }).minMapq, 20);
  assert.throws(() => parseCliOptions({ "min-mapq": "300" }), /<= 255/);
  assert.throws(() => parseCliOptions({ "target-depth": "0" }), />= 1/);
  assert.throws(() => parseCliOptions({ unknown: true }), /Unknown option/);
});

test("runCoverageQc computes indexed target coverage and rejects mismatched BAI", async () => {
  const work = await mkdtemp(join(tmpdir(), "coverage-qc-test-"));
  try {
    const syn = generateSyntheticBamCoverage();
    const bamPath = join(work, "panel.bam");
    const baiPath = join(work, "panel.bam.bai");
    const badBaiPath = join(work, "other.bam.bai");
    const bedPath = join(work, "targets.bed");
    await writeFile(bamPath, syn.bam.bytes);
    await writeFile(baiPath, syn.bai.bytes);
    await writeFile(badBaiPath, syn.bai.bytes);
    await writeFile(bedPath, syn.bed.text);

    await assert.rejects(
      () => runCoverageQc({ inputs: [bamPath, badBaiPath], outputDir: join(work, "bad") }),
      /does not match BAM file/,
    );

    const outDir = join(work, "out");
    const res = await runCoverageQc({ inputs: [bamPath, baiPath, bedPath], outputDir: outDir, options: { offline: true } });
    assert.deepEqual(res.files, ["panel_coverage.csv", "panel_coverage_summary.json"]);
    assert.equal(res.summary.usedBaiTargetedScan, true);
    assert.equal(res.summary.targetCount, 3);
    const csv = await readFile(join(outDir, "panel_coverage.csv"), "utf8");
    assert.equal(csv.trim().split("\n").length, 4);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("CLI bin handles --help, self-check, and rejects invalid arguments", () => {
  const help = spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: coverage-qc/);
  const self = spawnSync(process.execPath, [BIN, "self-check"], { encoding: "utf8" });
  assert.equal(self.status, 0);
  assert.equal(JSON.parse(self.stdout).ok, true);
  const bad = spawnSync(process.execPath, [BIN, "self-check", "--min-mapq", "10"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not valid for self-check/);
});
