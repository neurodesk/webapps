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
  assert.ok(Math.abs(info.phantom.breadthTarget - 63.64) < 0.1);
});

test("parseCliOptions validates flags strictly", () => {
  assert.equal(parseCliOptions({ "min-mapq": "20", "target-depth": "30", "include-duplicates": true }).minMapq, 20);
  assert.throws(() => parseCliOptions({ "min-mapq": "61" }), /<= 60/);
  assert.throws(() => parseCliOptions({ "target-depth": "0" }), />= 1/);
  assert.throws(() => parseCliOptions({ "target-depth": "501" }), /<= 500/);
  assert.throws(() => parseCliOptions({ unknown: true }), /Unknown option/);
});

test("runCoverageQc reports breadthTarget dynamically and rejects mismatched BAI or missing output dir", async () => {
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
    await assert.rejects(
      () => runCoverageQc({ inputs: [bamPath, baiPath], outputDir: join(work, "targets.bed") }),
      /looks like an input file/,
    );

    const outDef = join(work, "out-def");
    const resDef = await runCoverageQc({ inputs: [bamPath, baiPath, bedPath], outputDir: outDef, options: { offline: true } });
    assert.deepEqual(resDef.files, ["panel_coverage.csv", "panel_coverage_summary.json"]);
    assert.equal(resDef.summary.usedBaiTargetedScan, true);
    assert.equal(resDef.summary.targetDepth, 20);
    assert.equal(resDef.summary.breadthTarget, resDef.summary.breadth20x);
    const csvDef = await readFile(join(outDef, "panel_coverage.csv"), "utf8");
    const defHeaders = csvDef.split("\n")[0].split(",");
    assert.equal(new Set(defHeaders).size, defHeaders.length, "default CSV headers must be unique");
    assert.equal(defHeaders.at(-1), "breadthTarget");

    const out10 = join(work, "out-10");
    const res10 = await runCoverageQc({ inputs: [bamPath, baiPath, bedPath], outputDir: out10, options: { "target-depth": "10", offline: true } });
    assert.equal(res10.summary.breadthTarget, 100);
    const csv10 = await readFile(join(out10, "panel_coverage.csv"), "utf8");
    const headers10 = csv10.split("\n")[0].split(",");
    assert.equal(new Set(headers10).size, headers10.length, "--target-depth 10 CSV headers must be unique");

    const out25 = join(work, "out-25");
    const res25 = await runCoverageQc({ inputs: [bamPath, baiPath, bedPath], outputDir: out25, options: { "target-depth": "25", offline: true } });
    assert.ok(res25.summary.breadthTarget < res10.summary.breadthTarget);
    const csv25 = await readFile(join(out25, "panel_coverage.csv"), "utf8");
    assert.notEqual(csv10, csv25);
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
