#!/usr/bin/env node
// Portable release validation for @neurodesk/read-mapper.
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
  : [process.execPath, fileURLToPath(new URL("../bin/read-mapper.js", import.meta.url))];

const examples = JSON.parse(await readFile(new URL("../../../apps/read-mapper/examples.json", import.meta.url), "utf8"));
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
  const example = validationExample("read-mapper", examples, id);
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

const work = await mkdtemp(join(tmpdir(), "read-mapper-cli-check-"));
try {
  const [synReads, synRef] = await prefetchExample("synthetic-amplicon-reads", work);
  const [sarsReads, sarsRef] = await prefetchExample("real-sars2-srr11140744-mapping", work);

  const selfCheck = runCli(["self-check"]);
  check(selfCheck.status === 0, `self-check exits 0 (status ${selfCheck.status})`);
  const selfInfo = JSON.parse(selfCheck.stdout.trim());
  check(selfInfo.ok === true && selfInfo.phantom?.mappingRatePct >= 80, `self-check phantom verified (${selfInfo.version})`);

  const outSyn = join(work, "out-syn");
  const runSyn = runCli([synReads, synRef, outSyn, "--offline"]);
  check(runSyn.status === 0, `synthetic-amplicon-reads exits 0${runSyn.status ? ` (${runSyn.stderr.trim()})` : ""}`);
  const synSum = JSON.parse(await readFile(join(outSyn, "synthetic-reads_mapping_summary.json"), "utf8")).summary;
  check(synSum.totalReads === 120 && synSum.mappingRatePct >= 90, `synthetic mapped ${synSum.mappedReads}/${synSum.totalReads} (${synSum.mappingRatePct.toFixed(1)}%)`);
  const baiBytes = await readFile(join(outSyn, "synthetic-reads.bam.bai"));
  check(baiBytes.subarray(0, 4).toString("ascii") === "BAI\x01", "exported BAI has valid BAI\\x01 magic");

  const outReal = join(work, "out-real");
  const runReal = runCli([sarsReads, sarsRef, outReal, "--offline"]);
  check(runReal.status === 0, `real-sars2-srr11140744-mapping exits 0${runReal.status ? ` (${runReal.stderr.trim()})` : ""}`);
  const realSum = JSON.parse(await readFile(join(outReal, "srr11140744-sars2-400reads_mapping_summary.json"), "utf8")).summary;
  check(realSum.totalReads === 400 && realSum.mappingRatePct >= 80, `SARS-CoV-2 mapped ${realSum.mappedReads}/${realSum.totalReads} (${realSum.mappingRatePct.toFixed(1)}%)`);
} finally {
  await rm(work, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`\nAll @neurodesk/read-mapper portable CLI checks passed${useUnshare ? " (network-isolated via unshare -rn)" : ""}.`);
