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

test("parseCliOptions validates impact tiers including HIGH_MODERATE and pass-only/include-unfiltered strictly", () => {
  assert.equal(parseCliOptions({ impact: "high_moderate" }).impactFilter, "HIGH_MODERATE");
  assert.equal(parseCliOptions({ impact: "high", gene: "TP53", "all-transcripts": true }).impactFilter, "HIGH");
  assert.equal(parseCliOptions({ "all-transcripts": true }).pickWorst, false);
  assert.deepEqual(
    {
      passOnly: parseCliOptions({ "pass-only": true }).passOnly,
      includeUnfiltered: parseCliOptions({ "pass-only": true }).includeUnfiltered,
    },
    { passOnly: true, includeUnfiltered: false },
  );
  assert.deepEqual(
    {
      passOnly: parseCliOptions({ "pass-only": true, "include-unfiltered": true }).passOnly,
      includeUnfiltered: parseCliOptions({ "pass-only": true, "include-unfiltered": true }).includeUnfiltered,
    },
    { passOnly: true, includeUnfiltered: true },
  );
  assert.throws(() => parseCliOptions({ "include-unfiltered": true }), /requires --pass-only/);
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

test("CLI bin handles --help, self-check, --pass-only/--include-unfiltered filtering, and rejects invalid arguments", async () => {
  const help = spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /HIGH_MODERATE/);
  assert.match(help.stdout, /--include-unfiltered/);
  assert.match(help.stdout, /Keep only FILTER=PASS records, matching the Variant Effects web app\./);
  const self = spawnSync(process.execPath, [BIN, "self-check"], { encoding: "utf8" });
  assert.equal(self.status, 0);
  assert.equal(JSON.parse(self.stdout).ok, true);
  const bad = spawnSync(process.execPath, [BIN, "self-check", "--impact", "HIGH"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not valid for self-check/);

  const work = await mkdtemp(join(tmpdir(), "variant-effects-cli-filter-"));
  try {
    const vcfText = [
      "##fileformat=VCFv4.2",
      '##INFO=<ID=CSQ,Number=.,Type=String,Description="Consequence annotations from Ensembl VEP. Format: Allele|Consequence|IMPACT|SYMBOL|Gene|Feature_type|Feature|BIOTYPE">',
      "#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO",
      "chr1\t100\trs1\tA\tG\t99\tPASS\tCSQ=G|stop_gained|HIGH|TP53|ENSG00000141510|Transcript|ENST00000269305|protein_coding",
      "chr1\t200\trs2\tC\tT\t99\t.\tCSQ=T|missense_variant|MODERATE|BRCA1|ENSG00000012048|Transcript|ENST00000357654|protein_coding",
      "chr1\t300\trs3\tG\tA\t20\tLowQual\tCSQ=A|synonymous_variant|LOW|EGFR|ENSG00000146648|Transcript|ENST00000275493|protein_coding",
    ].join("\n") + "\n";
    const vcfPath = join(work, "filters.vcf");
    await writeFile(vcfPath, vcfText, "utf8");

    const passDir = join(work, "out-pass");
    const passRun = spawnSync(process.execPath, [BIN, vcfPath, passDir, "--pass-only"], { encoding: "utf8" });
    assert.equal(passRun.status, 0, passRun.stderr);
    const passResult = JSON.parse(passRun.stdout);
    assert.equal(passResult.summary.matchedCount, 1);
    const passCsv = await readFile(join(passDir, "filters_effects.csv"), "utf8");
    assert.match(passCsv, /TP53/);
    assert.doesNotMatch(passCsv, /BRCA1/);
    assert.doesNotMatch(passCsv, /EGFR/);

    const incDir = join(work, "out-pass-unfiltered");
    const incRun = spawnSync(process.execPath, [BIN, vcfPath, incDir, "--pass-only", "--include-unfiltered"], { encoding: "utf8" });
    assert.equal(incRun.status, 0, incRun.stderr);
    const incResult = JSON.parse(incRun.stdout);
    assert.equal(incResult.summary.matchedCount, 2);
    const incCsv = await readFile(join(incDir, "filters_effects.csv"), "utf8");
    assert.match(incCsv, /TP53/);
    assert.match(incCsv, /BRCA1/);
    assert.doesNotMatch(incCsv, /EGFR/);

    const invalidRun = spawnSync(process.execPath, [BIN, vcfPath, join(work, "out-bad"), "--include-unfiltered"], { encoding: "utf8" });
    assert.equal(invalidRun.status, 1);
    assert.match(invalidRun.stderr, /requires --pass-only/);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
