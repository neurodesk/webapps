#!/usr/bin/env node
// Portable release validation for @neurodesk/interval-tools.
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
  : [process.execPath, fileURLToPath(new URL("../bin/interval-tools.js", import.meta.url))];

const examples = JSON.parse(await readFile(new URL("../../../apps/interval-tools/examples.json", import.meta.url), "utf8"));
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
  const example = validationExample("interval-tools", examples, id);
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

const work = await mkdtemp(join(tmpdir(), "interval-tools-cli-check-"));
try {
  const [synA, synB] = await prefetchExample("synthetic-bed-pair", work);
  const [exonsPath, cdsPath] = await prefetchExample("real-tp53-exons-vs-cds", work);

  const selfCheck = runCli(["self-check"]);
  check(selfCheck.status === 0, `self-check exits 0 (status ${selfCheck.status})`);
  const selfInfo = JSON.parse(selfCheck.stdout.trim());
  check(selfInfo.ok === true && selfInfo.phantom?.intersectionBp > 0, `self-check phantom verified (${selfInfo.version})`);

  const outSyn = join(work, "out-syn");
  const runSyn = runCli([synA, synB, outSyn, "--op", "intersect", "--offline"]);
  check(runSyn.status === 0, `synthetic-bed-pair intersect exits 0${runSyn.status ? ` (${runSyn.stderr.trim()})` : ""}`);
  const synSum = JSON.parse(await readFile(join(outSyn, "synthetic-track-a_summary.json"), "utf8")).summary;
  check(synSum.resultCount > 0 && synSum.intersectionBp > 0 && typeof synSum.jaccard === "number", `synthetic intersect count=${synSum.resultCount}, jaccard=${synSum.jaccard.toFixed(4)}`);

  const outReal = join(work, "out-real");
  const runReal = runCli([exonsPath, cdsPath, outReal, "--op", "intersect", "--offline"]);
  check(runReal.status === 0, `real-tp53-exons-vs-cds exits 0${runReal.status ? ` (${runReal.stderr.trim()})` : ""}`);
  const realSum = JSON.parse(await readFile(join(outReal, "tp53-exons-grch38_summary.json"), "utf8")).summary;
  check(realSum.resultCount > 0 && realSum.totalResultBp > 1000, `TP53 exons∩CDS = ${realSum.resultCount} intervals, ${realSum.totalResultBp} bp`);
} finally {
  await rm(work, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`\nAll @neurodesk/interval-tools portable CLI checks passed${useUnshare ? " (network-isolated via unshare -rn)" : ""}.`);
