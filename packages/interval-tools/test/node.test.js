import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { generateSyntheticIntervals } from "@neurodesk/genomics-core/fixtures-wave2";
import { checkInstallation, parseCliOptions, runIntervalTools } from "../src/node.js";

const BIN = fileURLToPath(new URL("../bin/interval-tools.js", import.meta.url));

test("checkInstallation verifies synthetic BED Jaccard phantom offline", async () => {
  const info = await checkInstallation();
  assert.equal(info.ok, true);
  assert.ok(info.phantom.intersectionBp > 0);
});

test("parseCliOptions validates operations and parameters strictly", () => {
  assert.equal(parseCliOptions({ op: "SUBTRACT", "strand-specific": true }).operation, "subtract");
  assert.throws(() => parseCliOptions({ op: "union" }), /must be one of/);
  assert.throws(() => parseCliOptions({ "min-overlap": "0" }), />= 1/);
  assert.throws(() => parseCliOptions({ unknown: true }), /Unknown option/);
});

test("runIntervalTools executes intersect, merge, empty-track subtract, and complement with genome bounds", async () => {
  const work = await mkdtemp(join(tmpdir(), "interval-tools-test-"));
  try {
    const syn = generateSyntheticIntervals();
    const pathA = join(work, "a.bed");
    const pathB = join(work, "b.bed");
    const emptyB = join(work, "empty.bed");
    const genomePath = join(work, "hg.genome");
    await writeFile(pathA, syn.trackA.text);
    await writeFile(pathB, syn.trackB.text);
    await writeFile(emptyB, "");
    await writeFile(genomePath, "chr1\t2000\nchr2\t2000\n");

    const outInt = join(work, "out-int");
    const resInt = await runIntervalTools({ trackA: pathA, trackB: pathB, outputDir: outInt, options: { op: "intersect", offline: true } });
    assert.deepEqual(resInt.files, ["a_intersect.bed", "a_intersect_by_chrom.csv", "a_summary.json"]);
    assert.equal(resInt.summary.intersectionBp, syn.truth.intersectionBp);
    assert.equal(typeof resInt.summary.jaccard, "number");

    // Subtracting an empty Track B preserves Track A and emits a warning
    const outEmptySub = join(work, "out-empty-sub");
    const resEmptySub = await runIntervalTools({ trackA: pathA, trackB: emptyB, outputDir: outEmptySub, options: { op: "subtract" } });
    assert.equal(resEmptySub.summary.resultCount, resEmptySub.summary.trackACount);
    assert.ok(resEmptySub.summary.warnings.some((w) => /0 valid intervals/.test(w)));

    const outMerge = join(work, "out-merge");
    const resMerge = await runIntervalTools({ trackA: pathA, outputDir: outMerge, options: { op: "merge" } });
    assert.ok(resMerge.summary.resultCount > 0);
    await assert.rejects(() => runIntervalTools({ trackA: pathA, trackB: pathB, outputDir: join(work, "bad"), options: { op: "merge" } }), /only Track A/);

    const outComp = join(work, "out-comp");
    const resComp = await runIntervalTools({ trackA: pathA, trackB: genomePath, outputDir: outComp, options: { op: "complement" } });
    const compBed = await readFile(join(outComp, "a_complement.bed"), "utf8");
    assert.ok(compBed.includes("2000"));
    assert.equal(resComp.summary.warnings.length, 0);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("CLI bin handles --help, self-check, and rejects invalid arguments", () => {
  const help = spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: interval-tools/);
  assert.match(help.stdout, /\.genome/);
  const self = spawnSync(process.execPath, [BIN, "self-check"], { encoding: "utf8" });
  assert.equal(self.status, 0);
  assert.equal(JSON.parse(self.stdout).ok, true);
  const bad = spawnSync(process.execPath, [BIN, "self-check", "--op", "merge"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not valid for self-check/);
});
