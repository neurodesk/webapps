#!/usr/bin/env node
// Portable release validation for @neurodesk/vcf-inspect.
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
  : [process.execPath, fileURLToPath(new URL("../bin/vcf-inspect.js", import.meta.url))];

const examples = JSON.parse(await readFile(new URL("../../../apps/vcf-inspect/examples.json", import.meta.url), "utf8"));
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
  const example = validationExample("vcf-inspect", examples, id);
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

const work = await mkdtemp(join(tmpdir(), "vcf-inspect-cli-check-"));
try {
  const synPath = await prefetch("synthetic-vcf-chr20-21", work);
  const giabPath = await prefetch("giab-ashkenazim-trio-grch38", work);

  const selfCheck = runCli(["self-check"]);
  check(selfCheck.status === 0, `self-check exits 0 (status ${selfCheck.status})`);
  const selfInfo = JSON.parse(selfCheck.stdout.trim());
  check(selfInfo.ok === true && selfInfo.phantom?.totalRecords === 12, `self-check phantom verified (${selfInfo.version})`);

  const outSyn = join(work, "out-syn");
  const runSyn = runCli([synPath, outSyn, "--offline"]);
  check(runSyn.status === 0, `synthetic-vcf-chr20-21 (default PASS-only) exits 0${runSyn.status ? ` (${runSyn.stderr.trim()})` : ""}`);
  const synSum = JSON.parse(await readFile(join(outSyn, "synthetic-chr20-21_summary.json"), "utf8")).summary;
  check(synSum.totalRecords === 12 && synSum.matchedRecords === 11, `synthetic PASS records = ${synSum.matchedRecords}/${synSum.totalRecords}`);
  check(Math.abs(synSum.tsTvRatio - 2.0) < 1e-6, `synthetic PASS Ts/Tv = ${synSum.tsTvRatio} (expected 2.00)`);

  const outReal = join(work, "out-real");
  const runReal = runCli([giabPath, outReal, "--offline"]);
  check(runReal.status === 0, `giab-ashkenazim-trio-grch38 (PASS-only) exits 0${runReal.status ? ` (${runReal.stderr.trim()})` : ""}`);
  const realSum = JSON.parse(await readFile(join(outReal, "giab-hg002-trio-grch38_summary.json"), "utf8")).summary;
  check(realSum.matchedRecords === 2250 && realSum.totalRecords >= 2250, `GIAB Trio PASS records = ${realSum.matchedRecords}/${realSum.totalRecords} (expected 2250)`);
  check(Math.abs(realSum.tsTvRatio - 2.63) < 0.02, `GIAB Trio PASS Ts/Tv = ${realSum.tsTvRatio} (expected ~2.63)`);
  const filteredVcf = await readFile(join(outReal, "giab-hg002-trio-grch38_filtered.vcf"), "utf8");
  check(filteredVcf.includes("#CHROM\tPOS\tID\tREF\tALT"), "filtered VCF carries standard header");
} finally {
  await rm(work, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`\nAll @neurodesk/vcf-inspect portable CLI checks passed${useUnshare ? " (network-isolated via unshare -rn)" : ""}.`);
