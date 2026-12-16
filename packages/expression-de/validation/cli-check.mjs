#!/usr/bin/env node
// Portable release validation for @neurodesk/expression-de.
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
  : [process.execPath, fileURLToPath(new URL("../bin/expression-de.js", import.meta.url))];

const examples = JSON.parse(await readFile(new URL("../../../apps/expression-de/examples.json", import.meta.url), "utf8"));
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

async function prefetchExample(id, workDir) {
  const example = validationExample("expression-de", examples, id);
  const paths = [];
  for (const file of example.files) {
    const response = await fetch(file.url);
    if (!response.ok) throw new Error(`Failed to fetch ${file.url}: HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== file.bytes || sha256(bytes) !== file.sha256) {
      throw new Error(`${file.name}: integrity check failed`);
    }
    const target = join(workDir, file.name);
    await writeFile(target, bytes);
    paths.push(target);
  }
  return paths;
}

const work = await mkdtemp(join(tmpdir(), "expression-de-cli-check-"));
try {
  const [synCounts, synDesign] = await prefetchExample("synthetic-rnaseq-de", work);
  const [airCounts, airDesign] = await prefetchExample("real-airway-gse52778-de-counts", work);

  const selfCheck = runCli(["self-check"]);
  check(selfCheck.status === 0, `self-check exits 0 (status ${selfCheck.status})`);
  const selfInfo = JSON.parse(selfCheck.stdout.trim());
  check(selfInfo.ok === true && selfInfo.phantom?.upRegulated >= 5, `self-check phantom verified (${selfInfo.version})`);

  const outSyn = join(work, "out-syn");
  const runSyn = runCli([synCounts, synDesign, outSyn, "--offline"]);
  check(runSyn.status === 0, `synthetic-rnaseq-de exits 0${runSyn.status ? ` (${runSyn.stderr.trim()})` : ""}`);
  const synSum = JSON.parse(await readFile(join(outSyn, "synthetic-de-counts_de_summary.json"), "utf8")).summary;
  check(synSum.testedGeneCount === 120 && synSum.upRegulated >= 10 && synSum.downRegulated >= 10, `synthetic DE: ${synSum.upRegulated} up / ${synSum.downRegulated} down of ${synSum.testedGeneCount}`);

  const outReal = join(work, "out-real");
  const runReal = runCli([airCounts, airDesign, outReal, "--offline"]);
  check(runReal.status === 0, `real-airway-gse52778-de-counts exits 0${runReal.status ? ` (${runReal.stderr.trim()})` : ""}`);
  const realSum = JSON.parse(await readFile(join(outReal, "gse52778-airway-counts_de_summary.json"), "utf8")).summary;
  check(realSum.testedGeneCount === 800 && realSum.upRegulated === 53 && realSum.downRegulated === 13, `airway GSE52778 DE: ${realSum.upRegulated} up / ${realSum.downRegulated} down of ${realSum.testedGeneCount}`);
  const csv = await readFile(join(outReal, "gse52778-airway-counts_de_results.csv"), "utf8");
  check(csv.includes("DUSP1") || csv.includes("ENSG00000120129") || csv.includes("FKBP5"), "airway DE results include canonical dexamethasone-response gene");
} finally {
  await rm(work, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`\nAll @neurodesk/expression-de portable CLI checks passed${useUnshare ? " (network-isolated via unshare -rn)" : ""}.`);
