// Node command-line interface for @neurodesk/fastq-qc.
import { linkSync } from "node:fs";
import {
  assertOutputDirNotInputFile,
  assertPlainOptions,
  logWarnings,
  parseBooleanOption,
  parseNumericOption,
  parseStringOption,
  validateCacheDir,
} from "@neurodesk/node-drivers/cli";
import {
  claimOutputDirectory,
  readInputAsFile,
  safeOutputStem,
  writeStagedOutputs,
} from "@neurodesk/node-drivers/output-dir";
import { analyzeFastq } from "@neurodesk/genomics-core/fastq";
import { generateSyntheticFastq } from "@neurodesk/genomics-core/fixtures";
import { buildProvenanceReport } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import packageJson from "../package.json" with { type: "json" };

const ALLOWED_OPTION_KEYS = new Set(["max-reads", "phred", "offline"]);

export function parseCliOptions(values = {}) {
  const opts = assertPlainOptions(values, ALLOWED_OPTION_KEYS, { prefixFlag: true, typeError: true });
  const maxReads = parseNumericOption(opts, "max-reads", {
    defaultValue: 250_000,
    min: 1,
    max: 10_000_000,
    integer: true,
  });
  const phredRaw = parseStringOption(opts, "phred", {
    defaultValue: "auto",
    allowed: ["auto", "33", "64"],
    caseInsensitive: true,
  });
  const phredOffset = phredRaw === "auto" ? "auto" : Number(phredRaw);
  parseBooleanOption(opts, "offline", false);
  return { maxReads, phredOffset };
}

export async function runFastqQc({
  input,
  outputDir,
  options = {},
  onLog = () => {},
  linkFn = linkSync,
} = {}) {
  const { maxReads, phredOffset } = parseCliOptions(options);
  assertOutputDirNotInputFile(outputDir);
  const inputFile = await readInputAsFile(input, { label: "FASTQ input", lazy: true });

  const claim = await claimOutputDirectory(outputDir);
  let succeeded = false;
  try {
    const started = performance.now();
    const result = await analyzeFastq(inputFile, { maxReads, phredOffset });
    logWarnings(result.warnings, onLog);
    onLog(`${inputFile.name}: ${result.totalReads.toLocaleString()} reads, ${result.totalBases.toLocaleString()} bp, mean Q${result.meanQuality.toFixed(1)}, GC ${(result.gcRate * 100).toFixed(1)}%`);

    const stem = safeOutputStem(inputFile.name, /\.(?:fastq|fq)(?:\.gz)?$/i, "fastq");
    const seconds = Number(((performance.now() - started) / 1000).toFixed(3));
    const provenance = buildProvenanceReport({
      app: "fastq-qc",
      version: packageJson.version,
      inputName: inputFile.name,
      parameters: { maxReads, phredOffset },
      summary: {
        totalReads: result.totalReads,
        totalBases: result.totalBases,
        minLength: result.minLength,
        maxLength: result.maxLength,
        meanLength: result.meanLength,
        n50: result.n50,
        meanQuality: result.meanQuality,
        q20Rate: result.q20Rate,
        q30Rate: result.q30Rate,
        gcRate: result.gcRate,
        nBaseRate: result.nBaseRate,
        duplicationRate: result.duplicationRate,
        phredOffset: result.phredOffset,
        phredAmbiguous: result.phredAmbiguous,
        truncatedByLimit: result.truncatedByLimit,
        maxReadsLimit: result.maxReadsLimit,
        warnings: result.warnings,
        modules: result.modules,
        adapters: result.adapters,
        seconds,
      },
    });

    const perBaseTsv = serializeDelimited(
      ["position", "count", "mean_q", "q25", "median_q", "q75", "frac_a", "frac_c", "frac_g", "frac_t", "frac_n"],
      result.perBaseQuality.map((q, idx) => {
        const b = result.perBaseComposition[idx] ?? { a: 0, c: 0, g: 0, t: 0, n: 0 };
        return [
          q.position,
          q.count,
          q.mean.toFixed(3),
          q.q25,
          q.median,
          q.q75,
          b.a.toFixed(4),
          b.c.toFixed(4),
          b.g.toFixed(4),
          b.t.toFixed(4),
          b.n.toFixed(4),
        ];
      }),
      "\t",
    );

    const encoder = new TextEncoder();
    const outputs = [
      { name: `${stem}_fastq_qc.json`, bytes: encoder.encode(`${JSON.stringify({ ...provenance, result }, null, 2)}\n`) },
      { name: `${stem}_per_base_qc.tsv`, bytes: encoder.encode(perBaseTsv) },
    ];
    const written = await writeStagedOutputs(claim.directory, outputs, { claim, linkFn });
    succeeded = true;
    return {
      outputDir: claim.directory,
      files: written,
      summary: provenance.summary,
    };
  } finally {
    await claim.release({ removeDirIfEmpty: !succeeded });
  }
}

export async function checkInstallation({ cacheDir } = {}) {
  const resolvedCache = validateCacheDir(cacheDir);
  const { gzipped } = generateSyntheticFastq({ readCount: 24, readLength: 80 });
  const result = await analyzeFastq(gzipped);
  if (result.totalReads !== 24 || result.totalBases !== 1920 || result.phredOffset !== 33) {
    throw new Error("FASTQ QC self-check failed: synthetic fixture metrics mismatch.");
  }
  return {
    ok: true,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    executable: process.execPath,
    version: packageJson.version,
    ...(resolvedCache !== undefined ? { cacheDir: resolvedCache } : {}),
    phantom: {
      totalReads: result.totalReads,
      totalBases: result.totalBases,
      phredOffset: result.phredOffset,
      meanQuality: Number(result.meanQuality.toFixed(2)),
    },
  };
}
