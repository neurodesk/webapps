#!/usr/bin/env node
// Portable release validation for @neurodesk/coverage-qc.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { executable: { type: "string" } } });
const command = values.executable
  ? [resolve(values.executable)]
  : [process.execPath, fileURLToPath(new URL("../bin/coverage-qc.js", import.meta.url))];

const examples = JSON.parse(await readFile(new URL("../../../apps/coverage-qc/examples.json", import.meta.url), "utf8"));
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
  const example = examples.find((entry) => entry.id === id);
  if (!example) throw new Error(`Missing Coverage QC example "${id}" in apps/coverage-qc/examples.json`);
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

const work = await mkdtemp(join(tmpdir(), "coverage-qc-cli-check-"));
try {
  const inputs = await prefetchExample("pasilla-chr4", work);

  const selfCheck = runCli(["self-check"]);
  check(selfCheck.status === 0, `self-check exits 0 (status ${selfCheck.status})`);
  const selfInfo = JSON.parse(selfCheck.stdout.trim());
  check(selfInfo.ok === true && selfInfo.phantom?.usedBaiTargetedScan === true, `self-check phantom verified (${selfInfo.version})`);

  const out = join(work, "out-chr4");
  const run = runCli([...inputs, out, "--offline"]);
  check(run.status === 0, `pasilla-chr4 exits 0${run.status ? ` (${run.stderr.trim()})` : ""}`);
  const { summary } = JSON.parse(await readFile(join(out, "untreated1_chr4_coverage_summary.json"), "utf8"));
  check(summary.usedBaiTargetedScan === true && summary.targetCount === 1, "used BAI index for one BED target");
  check(summary.mappedReads === 204355 && !summary.truncated, "read all 204,355 mapped alignments");
  check(summary.meanDepth === 11.3375 && summary.breadth20x === 12.19, "mean depth 11.3375x and 12.19% coverage at 20x");
  const csv = await readFile(join(out, "untreated1_chr4_coverage.csv"), "utf8");
  const [header, ...rows] = csv.trimEnd().split(/\r?\n/);
  check(header.startsWith("name,chrom,start,end,length,reads,meanDepth,"), "coverage CSV header");
  check(rows.length === 1 && rows[0].startsWith("chr4,chr4,0,1351857,1351857,204355,11.3375,"), "coverage CSV spans dm3 chromosome 4");
} finally {
  await rm(work, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`\nAll @neurodesk/coverage-qc portable CLI checks passed${useUnshare ? " (network-isolated via unshare -rn)" : ""}.`);
