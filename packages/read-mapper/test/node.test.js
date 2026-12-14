import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { generateSyntheticReadMapper } from "@neurodesk/genomics-core/fixtures-wave4";
import { analyzeBamCoverage } from "@neurodesk/genomics-core/indexed";
import { checkInstallation, parseCliOptions, runReadMapper } from "../src/node.js";

const BIN = fileURLToPath(new URL("../bin/read-mapper.js", import.meta.url));

test("checkInstallation verifies synthetic amplicon mapping phantom offline", async () => {
  const info = await checkInstallation();
  assert.equal(info.ok, true);
  assert.ok(info.phantom.mappingRatePct >= 80);
});

test("parseCliOptions validates k, w, and min-mapq strictly", () => {
  assert.deepEqual(parseCliOptions({ k: "9", w: "4", "min-mapq": "20", circular: true }), { k: 9, w: 4, minMapq: 20, circular: true });
  assert.throws(() => parseCliOptions({ k: "5" }), />= 7/);
  assert.throws(() => parseCliOptions({ "min-mapq": "70" }), /<= 60/);
  assert.throws(() => parseCliOptions({ unknown: true }), /Unknown option/);
});

test("runReadMapper exports valid BAM+BAI named after first read file and guards swapped/duplicate inputs", async () => {
  const work = await mkdtemp(join(tmpdir(), "read-mapper-test-"));
  try {
    const syn = generateSyntheticReadMapper();
    const refPath = join(work, "amplicon.fasta");
    const readsPath = join(work, "reads.fastq");
    await writeFile(refPath, syn.reference.text);
    await writeFile(readsPath, syn.reads.text);

    // Swapped arguments (FASTQ passed as reference) must be rejected
    await assert.rejects(
      () => runReadMapper({ readPaths: [refPath], referencePath: readsPath, outputDir: join(work, "swapped") }),
      /looks like a FASTQ\/AB1 read file/,
    );
    // Duplicate read paths must be rejected
    await assert.rejects(
      () => runReadMapper({ readPaths: [readsPath, readsPath], referencePath: refPath, outputDir: join(work, "dup") }),
      /Duplicate read file/,
    );

    const outDir = join(work, "out");
    const res = await runReadMapper({ readPaths: [readsPath], referencePath: refPath, outputDir: outDir, options: { offline: true } });
    assert.deepEqual(res.files, ["reads.bam", "reads.bam.bai", "reads.sam", "reads_mapping_summary.json"]);
    assert.ok(res.summary.mappingRatePct >= 90);

    const bamBytes = new Uint8Array(await readFile(join(outDir, "reads.bam")));
    const baiBytes = new Uint8Array(await readFile(join(outDir, "reads.bam.bai")));
    const cov = await analyzeBamCoverage(bamBytes, { baiSource: baiBytes });
    assert.equal(cov.mappedReads, res.summary.mappedReads);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("CLI bin handles --help, self-check, and rejects invalid arguments", () => {
  const help = spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: read-mapper/);
  const self = spawnSync(process.execPath, [BIN, "self-check"], { encoding: "utf8" });
  assert.equal(self.status, 0);
  assert.equal(JSON.parse(self.stdout).ok, true);
  const bad = spawnSync(process.execPath, [BIN, "self-check", "--k", "11"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not valid for self-check/);
});
