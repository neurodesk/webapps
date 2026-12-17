#!/usr/bin/env node
// Portable release validation for @neurodesk/plasmid-verify.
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
  : [process.execPath, fileURLToPath(new URL("../bin/plasmid-verify.js", import.meta.url))];

const examples = JSON.parse(await readFile(new URL("../../../test/example-fixtures/plasmid-verify.json", import.meta.url), "utf8"));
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

const work = await mkdtemp(join(tmpdir(), "plasmid-verify-cli-check-"));
try {
  const [readsPath, refPath] = await prefetchExample("synthetic-plasmid-verify", work);

  const selfCheck = runCli(["self-check"]);
  check(selfCheck.status === 0, `self-check exits 0 (status ${selfCheck.status})`);
  const selfInfo = JSON.parse(selfCheck.stdout.trim());
  check(selfInfo.ok === true && selfInfo.phantom?.originSpanningReads >= 1, `self-check phantom verified (${selfInfo.version})`);

  const out = join(work, "out-plasmid");
  const run = runCli([readsPath, refPath, out, "--offline"]);
  check(run.status === 0, `synthetic-plasmid-verify exits 0${run.status ? ` (${run.stderr.trim()})` : ""}`);
  const summary = JSON.parse(await readFile(join(out, "pSYN_Verify_verification_summary.json"), "utf8")).summary;
  check(summary.variantCount === 2 && summary.originSpanningReads >= 1, `detected ${summary.variantCount} discrepancies with ${summary.originSpanningReads} origin-spanning reads`);
  const vcf = await readFile(join(out, "pSYN_Verify_discrepancies.vcf"), "utf8");
  check(vcf.includes("#CHROM\tPOS\tID\tREF\tALT"), "discrepancies VCF carries standard header");
  const fasta = await readFile(join(out, "pSYN_Verify_consensus.fasta"), "utf8");
  check(fasta.startsWith(">pSYN_Verify"), "consensus FASTA starts with plasmid header");
} finally {
  await rm(work, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`\nAll @neurodesk/plasmid-verify portable CLI checks passed${useUnshare ? " (network-isolated via unshare -rn)" : ""}.`);
