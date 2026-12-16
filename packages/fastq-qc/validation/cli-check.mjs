#!/usr/bin/env node
// Portable release validation for @neurodesk/fastq-qc.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { validationExample } from "../../../test-utils/example-fixtures.mjs";

const { values } = parseArgs({ options: { executable: { type: "string" } } });
const command = values.executable
  ? [resolve(values.executable)]
  : [process.execPath, fileURLToPath(new URL("../bin/fastq-qc.js", import.meta.url))];

const examples = JSON.parse(await readFile(new URL("../../../apps/fastq-qc/examples.json", import.meta.url), "utf8"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const failures = [];
function check(passed, message) {
  if (!passed) failures.push(message);
  console.log(`${passed ? "PASS" : "FAIL"} ${message}`);
}

const useUnshare = process.platform === "linux" && spawnSync("unshare", ["-rn", "true"], { stdio: "ignore" }).status === 0;
function runCli(args) {
  const fullCmd = useUnshare ? ["unshare", "-rn", ...command, ...args] : [...command, ...args];
  const run = spawnSync(fullCmd[0], fullCmd.slice(1), { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
  if (run.error) throw run.error;
  return run;
}

async function prefetch(id, workDir) {
  const example = validationExample("fastq-qc", examples, id);
  const file = example.files[0];
  const response = await fetch(file.url);
  if (!response.ok) throw new Error(`Failed to fetch ${file.url}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength !== file.bytes || sha256(bytes) !== file.sha256) {
    throw new Error(`${file.name}: integrity check failed`);
  }
  const target = join(workDir, file.name);
  await writeFile(target, bytes);
  return target;
}

const work = await mkdtemp(join(tmpdir(), "fastq-qc-cli-check-"));
try {
  const syntheticPath = await prefetch("synthetic-fastq-reads", work);
  const sarsPath = await prefetch("real-sars2-miseq-srr11140744", work);

  const selfCheck = runCli(["self-check"]);
  check(selfCheck.status === 0, `self-check exits 0 (status ${selfCheck.status})`);
  const selfInfo = JSON.parse(selfCheck.stdout.trim());
  check(selfInfo.ok === true && selfInfo.phantom?.totalReads === 24, `self-check phantom verified (${selfInfo.version})`);

  const outSyn = join(work, "out-syn");
  const runSyn = runCli([syntheticPath, outSyn, "--offline"]);
  check(runSyn.status === 0, `synthetic-fastq-reads exits 0${runSyn.status ? ` (${runSyn.stderr.trim()})` : ""}`);
  const synReport = JSON.parse(await readFile(join(outSyn, "synthetic-reads_fastq_qc.json"), "utf8"));
  check(synReport.summary.totalReads === 200, `synthetic reads = ${synReport.summary.totalReads} (expected 200)`);
  check(synReport.summary.totalBases === 20000, `synthetic bases = ${synReport.summary.totalBases} (expected 20000)`);
  const synTsv = await readFile(join(outSyn, "synthetic-reads_per_base_qc.tsv"), "utf8");
  check(synTsv.startsWith("position\tcount\tmean_q\t") && synTsv.trim().split("\n").length === 101, "per-base TSV has 100 positions + header");

  const outReal = join(work, "out-real");
  const runReal = runCli([sarsPath, outReal, "--offline"]);
  check(runReal.status === 0, `real-sars2-miseq-srr11140744 exits 0${runReal.status ? ` (${runReal.stderr.trim()})` : ""}`);
  const realReport = JSON.parse(await readFile(join(outReal, "srr11140744-sars2-400reads_fastq_qc.json"), "utf8"));
  check(realReport.summary.totalReads === 400, `SARS-CoV-2 real reads = ${realReport.summary.totalReads} (expected 400)`);
  check(realReport.summary.phredOffset === 33 && realReport.summary.gcRate > 0.3 && realReport.summary.gcRate < 0.5, `SARS-CoV-2 GC ${(realReport.summary.gcRate * 100).toFixed(1)}% & Phred+33`);
} finally {
  await rm(work, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`\nAll @neurodesk/fastq-qc portable CLI checks passed${useUnshare ? " (network-isolated via unshare -rn)" : ""}.`);
