#!/usr/bin/env node
// Portable release validation for @neurodesk/variant-effects.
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
  : [process.execPath, fileURLToPath(new URL("../bin/variant-effects.js", import.meta.url))];

const examples = JSON.parse(await readFile(new URL("../../../apps/variant-effects/examples.json", import.meta.url), "utf8"));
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
  const example = validationExample("variant-effects", examples, id);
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

const work = await mkdtemp(join(tmpdir(), "variant-effects-cli-check-"));
try {
  const synPath = await prefetch("synthetic-vep-vcf", work);
  const realPath = await prefetch("real-tp53-ensembl-vep", work);

  const selfCheck = runCli(["self-check"]);
  check(selfCheck.status === 0, `self-check exits 0 (status ${selfCheck.status})`);
  const selfInfo = JSON.parse(selfCheck.stdout.trim());
  check(selfInfo.ok === true && selfInfo.phantom?.totalVariants === 16, `self-check phantom verified (${selfInfo.version})`);

  const outSyn = join(work, "out-syn");
  const runSyn = runCli([synPath, outSyn, "--offline"]);
  check(runSyn.status === 0, `synthetic-vep-vcf exits 0${runSyn.status ? ` (${runSyn.stderr.trim()})` : ""}`);
  const synSum = JSON.parse(await readFile(join(outSyn, "synthetic-vep_effects_summary.json"), "utf8")).summary;
  check(synSum.totalVariants === 16 && synSum.annotationSource === "VEP", `synthetic VEP = 16 variants`);

  const outReal = join(work, "out-real");
  const runReal = runCli([realPath, outReal, "--offline"]);
  check(runReal.status === 0, `real-tp53-ensembl-vep exits 0${runReal.status ? ` (${runReal.stderr.trim()})` : ""}`);
  const realSum = JSON.parse(await readFile(join(outReal, "tp53-ensembl-grch38-vep_effects_summary.json"), "utf8")).summary;
  check(realSum.totalVariants === 195 && realSum.annotatedVariants === 195, `real TP53 VEP = ${realSum.annotatedVariants}/${realSum.totalVariants} annotated`);
  check(realSum.impactCounts.HIGH > 0 && realSum.impactCounts.MODERATE > 0, `real TP53 VEP HIGH=${realSum.impactCounts.HIGH} MODERATE=${realSum.impactCounts.MODERATE}`);
} finally {
  await rm(work, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`\nAll @neurodesk/variant-effects portable CLI checks passed${useUnshare ? " (network-isolated via unshare -rn)" : ""}.`);
