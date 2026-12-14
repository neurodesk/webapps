import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { generateSyntheticPlasmidVerify } from "@neurodesk/genomics-core/fixtures-wave4";
import { checkInstallation, parseCliOptions, runPlasmidVerify } from "../src/node.js";

const BIN = fileURLToPath(new URL("../bin/plasmid-verify.js", import.meta.url));

test("checkInstallation verifies synthetic circular plasmid phantom offline", async () => {
  const info = await checkInstallation();
  assert.equal(info.ok, true);
  assert.ok(info.phantom.variantCount >= 2);
  assert.ok(info.phantom.originSpanningReads >= 1);
});

test("parseCliOptions validates depth, alt fraction, and linear flag strictly", () => {
  assert.deepEqual(parseCliOptions({ "min-depth": "5", "min-alt-fraction": "0.3", linear: true }), {
    minDepth: 5,
    minAltFraction: 0.3,
    circular: false,
  });
  assert.throws(() => parseCliOptions({ "min-depth": "0" }), />= 1/);
  assert.throws(() => parseCliOptions({ "min-alt-fraction": "1.5" }), /<= 1/);
  assert.throws(() => parseCliOptions({ unknown: true }), /Unknown option/);
});

test("runPlasmidVerify writes consensus FASTA, discrepancy VCF/CSV, and summary JSON", async () => {
  const work = await mkdtemp(join(tmpdir(), "plasmid-verify-test-"));
  try {
    const syn = generateSyntheticPlasmidVerify();
    const refPath = join(work, "plasmid.gb");
    const readsPath = join(work, "reads.fastq");
    await writeFile(refPath, syn.reference.text);
    await writeFile(readsPath, syn.reads.text);

    const outDir = join(work, "out");
    const res = await runPlasmidVerify({ readPaths: [readsPath], referencePath: refPath, outputDir: outDir, options: { offline: true } });
    assert.equal(res.files.length, 4);
    assert.equal(res.summary.variantCount, 2);
    const csv = await readFile(join(outDir, res.files.find((f) => f.endsWith(".csv"))), "utf8");
    assert.equal(csv.trim().split("\n").length, 3);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("CLI bin handles --help, self-check, and rejects invalid arguments", () => {
  const help = spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: plasmid-verify/);
  const self = spawnSync(process.execPath, [BIN, "self-check"], { encoding: "utf8" });
  assert.equal(self.status, 0);
  assert.equal(JSON.parse(self.stdout).ok, true);
  const bad = spawnSync(process.execPath, [BIN, "self-check", "--linear"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not valid for self-check/);
});
