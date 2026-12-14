import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { generateSyntheticVariantEffects } from "@neurodesk/genomics-core/fixtures-wave3";
import { checkInstallation, parseCliOptions, runVariantEffects } from "../src/node.js";

const BIN = fileURLToPath(new URL("../bin/variant-effects.js", import.meta.url));

test("checkInstallation verifies synthetic VEP VCF phantom offline", async () => {
  const info = await checkInstallation();
  assert.equal(info.ok, true);
  assert.equal(info.phantom.totalVariants, 16);
});

test("parseCliOptions validates impact tiers including HIGH_MODERATE strictly", () => {
  assert.equal(parseCliOptions({ impact: "high_moderate" }).impactFilter, "HIGH_MODERATE");
  assert.equal(parseCliOptions({ impact: "high", gene: "TP53", "all-transcripts": true }).impactFilter, "HIGH");
  assert.equal(parseCliOptions({ "all-transcripts": true }).pickWorst, false);
  assert.throws(() => parseCliOptions({ impact: "SEVERE" }), /must be one of/);
  assert.throws(() => parseCliOptions({ unknown: true }), /Unknown option/);
});

test("runVariantEffects parses VEP CSQ VCF, supports HIGH_MODERATE, and reports consequences/truncation explicitly", async () => {
  const work = await mkdtemp(join(tmpdir(), "variant-effects-test-"));
  try {
    const syn = generateSyntheticVariantEffects();
    const vcfPath = join(work, "vep.vcf.gz");
    await writeFile(vcfPath, syn.vcfGz.bytes);

    const outDir = join(work, "out");
    const res = await runVariantEffects({ input: vcfPath, outputDir: outDir, options: { impact: "HIGH_MODERATE", offline: true } });
    assert.deepEqual(res.files, ["vep_effects.csv", "vep_effects_summary.json"]);
    assert.equal(res.summary.totalVariants, 16);
    assert.equal(res.summary.matchedCount, syn.truth.high + syn.truth.moderate);
    assert.equal(res.summary.exportedCount, res.summary.matchedCount);
    assert.equal(res.summary.exportTruncated, false);
    assert.ok(Array.isArray(res.summary.consequences) && res.summary.consequences.length > 0);
    const csv = await readFile(join(outDir, "vep_effects.csv"), "utf8");
    assert.equal(csv.trim().split("\n").length, res.summary.matchedCount + 1);

    // Bounded maxExport reports exportTruncated + warning instead of silent truncation
    const outCap = join(work, "out-cap");
    const logs = [];
    const resCap = await runVariantEffects({
      input: vcfPath,
      outputDir: outCap,
      options: { impact: "ALL" },
      maxExport: 5,
      onLog: (m) => logs.push(m),
    });
    assert.equal(resCap.summary.matchedCount, 16);
    assert.equal(resCap.summary.exportedCount, 5);
    assert.equal(resCap.summary.exportTruncated, true);
    assert.ok(resCap.summary.warnings.some((w) => /truncated at 5 of 16/.test(w)));
    assert.ok(logs.some((l) => /Warning:.*truncated at 5 of 16/.test(l)));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("CLI bin handles --help, self-check, and rejects invalid arguments", () => {
  const help = spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /HIGH_MODERATE/);
  const self = spawnSync(process.execPath, [BIN, "self-check"], { encoding: "utf8" });
  assert.equal(self.status, 0);
  assert.equal(JSON.parse(self.stdout).ok, true);
  const bad = spawnSync(process.execPath, [BIN, "self-check", "--impact", "HIGH"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not valid for self-check/);
});
