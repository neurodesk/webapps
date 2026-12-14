import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { generateSyntheticExpressionDe } from "@neurodesk/genomics-core/fixtures-wave4";
import { checkInstallation, parseCliOptions, runExpressionDe } from "../src/node.js";

const BIN = fileURLToPath(new URL("../bin/expression-de.js", import.meta.url));

test("checkInstallation verifies synthetic DE cohort phantom offline", async () => {
  const info = await checkInstallation();
  assert.equal(info.ok, true);
  assert.ok(info.phantom.upRegulated >= 5 && info.phantom.downRegulated >= 5);
});

test("parseCliOptions validates normalization and thresholds strictly", () => {
  assert.equal(parseCliOptions({ norm: "CPM", fdr: "0.01", lfc: "1.5", "min-count": "20" }).normalization, "cpm");
  assert.throws(() => parseCliOptions({ norm: "tmm" }), /must be one of/);
  assert.throws(() => parseCliOptions({ fdr: "0.9" }), /<= 0.5/);
  assert.throws(() => parseCliOptions({ unknown: true }), /Unknown option/);
});

test("runExpressionDe writes DE results CSV and provenance JSON atomically", async () => {
  const work = await mkdtemp(join(tmpdir(), "expression-de-test-"));
  try {
    const syn = generateSyntheticExpressionDe();
    const countsPath = join(work, "counts.tsv");
    const designPath = join(work, "design.tsv");
    await writeFile(countsPath, syn.counts.text);
    await writeFile(designPath, syn.design.text);

    const outDir = join(work, "out");
    const res = await runExpressionDe({ countsPath, designPath, outputDir: outDir, options: { offline: true } });
    assert.deepEqual(res.files, ["counts_de_results.csv", "counts_de_summary.json"]);
    assert.equal(res.summary.testedGeneCount, 120);
    assert.ok(Array.isArray(res.summary.samples) && res.summary.samples.length === 6);
    assert.ok(Array.isArray(res.summary.topGenes) && res.summary.topGenes.length === 20);
    const csv = await readFile(join(outDir, "counts_de_results.csv"), "utf8");
    assert.equal(csv.trim().split("\n").length, 121);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("CLI bin handles --help, self-check, and rejects invalid arguments", () => {
  const help = spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: expression-de/);
  const self = spawnSync(process.execPath, [BIN, "self-check"], { encoding: "utf8" });
  assert.equal(self.status, 0);
  assert.equal(JSON.parse(self.stdout).ok, true);
  const bad = spawnSync(process.execPath, [BIN, "self-check", "--norm", "cpm"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not valid for self-check/);
});
