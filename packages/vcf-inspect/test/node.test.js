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
});

test("parseCliOptions validates flags strictly", () => {
  const def = parseCliOptions({});
  assert.equal(def.passOnly, false);
  assert.equal(def.minQual, null);
  assert.equal(parseCliOptions({ "pass-only": true, "min-qual": "30", "min-depth": "10", chrom: "chr20" }).chrom, "chr20");
  assert.throws(() => parseCliOptions({ "min-qual": "-1" }), />= 0/);
  assert.throws(() => parseCliOptions({ unknown: true }), /Unknown option/);
});

test("runVcfInspect filters BGZF VCF and exports VCF, TSV, and summary JSON", async () => {
  const work = await mkdtemp(join(tmpdir(), "vcf-inspect-test-"));
  try {
    const { bgzf } = generateSyntheticVcf();
    const vcfPath = join(work, "cohort.vcf.gz");
    await writeFile(vcfPath, bgzf);
    const outDir = join(work, "out");
    const res = await runVcfInspect({ input: vcfPath, outputDir: outDir, options: { "pass-only": true, offline: true } });
    assert.deepEqual(res.files, ["cohort_filtered.vcf", "cohort_variants.tsv", "cohort_summary.json"]);
    assert.equal(res.summary.totalRecords, 12);
    assert.ok(res.summary.matchedRecords < 12 && res.summary.matchedRecords > 0);
    const tsv = await readFile(join(outDir, "cohort_variants.tsv"), "utf8");
    assert.equal(tsv.trim().split("\n").length, res.summary.matchedRecords + 1);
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
