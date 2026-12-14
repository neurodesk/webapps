import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { generateSyntheticVcf } from "@neurodesk/genomics-core/fixtures";
import { checkInstallation, parseCliOptions, runVcfInspect } from "../src/node.js";

const BIN = fileURLToPath(new URL("../bin/vcf-inspect.js", import.meta.url));

test("checkInstallation verifies synthetic BGZF VCF phantom offline", async () => {
  const info = await checkInstallation();
  assert.equal(info.ok, true);
  assert.equal(info.phantom.totalRecords, 12);
  assert.equal(info.phantom.matchedRecords, 11);
});

test("parseCliOptions matches browser PASS-only default and zero-threshold semantics", () => {
  const def = parseCliOptions({});
  assert.equal(def.passOnly, true);
  assert.equal(def.minQual, null);
  assert.equal(def.minDepth, null);
  assert.equal(parseCliOptions({ all: true }).passOnly, false);
  assert.throws(() => parseCliOptions({ "pass-only": true, all: true }), /cannot be used together/);
  assert.equal(parseCliOptions({ "min-qual": "0", "min-depth": "0" }).minQual, null);
  assert.equal(parseCliOptions({ "min-qual": "0", "min-depth": "0" }).minDepth, null);
  assert.equal(parseCliOptions({ "min-qual": "30", "min-depth": "10", chrom: "chr20" }).chrom, "chr20");
  assert.throws(() => parseCliOptions({ "min-qual": "-1" }), />= 0/);
  assert.throws(() => parseCliOptions({ unknown: true }), /Unknown option/);
});

test("runVcfInspect defaults to PASS-only, supports --all, and keeps missing QUAL/DP at 0 thresholds", async () => {
  const work = await mkdtemp(join(tmpdir(), "vcf-inspect-test-"));
  try {
    const { bgzf } = generateSyntheticVcf();
    const vcfPath = join(work, "cohort.vcf.gz");
    await writeFile(vcfPath, bgzf);

    // Default PASS-only matches browser (11/12, Ts/Tv 2.0)
    const outPass = join(work, "out-pass");
    const resPass = await runVcfInspect({ input: vcfPath, outputDir: outPass, options: { offline: true } });
    assert.deepEqual(resPass.files, ["cohort_filtered.vcf", "cohort_variants.tsv", "cohort_summary.json"]);
    assert.equal(resPass.summary.totalRecords, 12);
    assert.equal(resPass.summary.matchedRecords, 11);
    assert.equal(resPass.summary.sampleCount, 2);
    assert.ok(Math.abs(resPass.summary.tsTvRatio - 2.0) < 1e-6);
    const tsv = await readFile(join(outPass, "cohort_variants.tsv"), "utf8");
    assert.equal(tsv.trim().split("\n").length, 12);

    // --all includes LowQual records (12/12)
    const outAll = join(work, "out-all");
    const resAll = await runVcfInspect({ input: vcfPath, outputDir: outAll, options: { all: true } });
    assert.equal(resAll.summary.matchedRecords, 12);

    // --min-qual 0 --min-depth 0 does not drop records with missing QUAL/DP
    const missingVcf = join(work, "missing.vcf");
    await writeFile(
      missingVcf,
      "##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\nchr1\t100\t.\tA\tG\t.\tPASS\t.\n",
    );
    const outZero = join(work, "out-zero");
    const resZero = await runVcfInspect({
      input: missingVcf,
      outputDir: outZero,
      options: { "min-qual": "0", "min-depth": "0" },
    });
    assert.equal(resZero.summary.matchedRecords, 1);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("CLI bin handles --help, self-check, and rejects invalid arguments", () => {
  const help = spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: vcf-inspect/);
  const self = spawnSync(process.execPath, [BIN, "self-check"], { encoding: "utf8" });
  assert.equal(self.status, 0);
  assert.equal(JSON.parse(self.stdout).ok, true);
  const bad = spawnSync(process.execPath, [BIN, "self-check", "--pass-only"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not valid for self-check/);
});
