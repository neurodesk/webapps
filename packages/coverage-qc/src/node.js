// Node command-line interface for @neurodesk/coverage-qc.
import { linkSync } from "node:fs";
import { basename } from "node:path";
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
import { generateSyntheticBamCoverage } from "@neurodesk/genomics-core/fixtures-wave3";
import { analyzeBamCoverage } from "@neurodesk/genomics-core/indexed";
import { buildProvenanceReport } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import packageJson from "../package.json" with { type: "json" };

const ALLOWED_OPTION_KEYS = new Set([
  "bai",
  "targets",
  "min-mapq",
  "target-depth",
  "include-duplicates",
  "offline",
]);

export function parseCliOptions(values = {}) {
  const opts = assertPlainOptions(values, ALLOWED_OPTION_KEYS, { prefixFlag: true, typeError: true });
  const baiPath = parseStringOption(opts, "bai", { defaultValue: "" }) || null;
  const targetsPath = parseStringOption(opts, "targets", { defaultValue: "" }) || null;
  const minMapq = parseNumericOption(opts, "min-mapq", { defaultValue: 0, min: 0, max: 60, integer: true });
  const targetDepth = parseNumericOption(opts, "target-depth", { defaultValue: 20, min: 1, max: 500, integer: true });
  const includeDuplicates = parseBooleanOption(opts, "include-duplicates", false);
  parseBooleanOption(opts, "offline", false);
  return { baiPath, targetsPath, minMapq, targetDepth, includeDuplicates };
}

function baiMatchesBam(bamName, baiName) {
  const lowerBam = bamName.toLowerCase();
  const lowerBai = baiName.toLowerCase();
  if (lowerBai === `${lowerBam}.bai`) return true;
  const stem = lowerBam.replace(/\.bam$/i, "");
  return lowerBai === `${stem}.bai`;
}

function classifyInputs(inputs, { baiPath, targetsPath }) {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new Error("Provide a .bam alignment file.");
  }
  let bam = null;
  let bai = baiPath;
  let targets = targetsPath;
  for (const item of inputs) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error("Input path must be a non-empty string.");
    }
    const name = basename(item);
    if (/\.bam$/i.test(name)) {
      if (bam) throw new Error("Provide only one .bam alignment file.");
      bam = item;
    } else if (/\.bai$/i.test(name)) {
      if (bai) throw new Error("Specify at most one .bai index file (positional or --bai).");
      bai = item;
    } else if (/\.(?:bed|gff3?|gtf)(?:\.gz)?$/i.test(name)) {
      if (targets) throw new Error("Specify at most one target intervals file (positional or --targets).");
      targets = item;
    } else {
      throw new Error(`Unrecognized coverage-qc input '${item}' (expected .bam, .bai, or .bed/.gff3/.gtf).`);
    }
  }
  if (!bam) throw new Error("No .bam alignment file provided.");
  if (bai && !baiMatchesBam(basename(bam), basename(bai))) {
    throw new Error(`Index file "${basename(bai)}" does not match BAM file "${basename(bam)}".`);
  }
  return { bam, bai, targets };
}

export async function runCoverageQc({
  inputs,
  outputDir,
  options = {},
  onLog = () => {},
  linkFn = linkSync,
} = {}) {
  const params = parseCliOptions(options);
  assertOutputDirNotInputFile(outputDir);
  const { bam, bai, targets } = classifyInputs(inputs, params);
  const bamFile = await readInputAsFile(bam, { label: "BAM input", lazy: true });
  const baiFile = bai ? await readInputAsFile(bai, { label: "BAI index", lazy: true }) : null;
  const targetFile = targets ? await readInputAsFile(targets, { label: "Target intervals", lazy: false }) : null;

  const claim = await claimOutputDirectory(outputDir);
  let succeeded = false;
  try {
    const started = performance.now();
    const excludeDups = !params.includeDuplicates;
    const excludeFlags = excludeDups ? 0x704 : 0x304;
    const result = await analyzeBamCoverage(bamFile, {
      baiSource: baiFile,
      bedSource: targetFile,
      minMapq: params.minMapq,
      targetDepth: params.targetDepth,
      excludeFlags,
    });
    logWarnings(result.warnings, onLog);
    onLog(
      `${bamFile.name}: ${result.mappedReads.toLocaleString()} mapped reads, mean depth ${result.meanDepth.toFixed(2)}x, breadth >=${params.targetDepth}x ${result.breadthTarget.toFixed(1)}%`,
    );

    const rows = result.hasTargets ? result.perTarget : result.perContig;
    const csvText = serializeDelimited(
      ["name", "chrom", "start", "end", "length", "reads", "meanDepth", "medianDepth", "breadth1x", "breadth10x", "breadth20x", "breadth30x", "breadthTarget"],
      rows.map((r) => [
        r.name,
        r.chrom,
        r.start,
        r.end,
        r.length,
        r.reads ?? 0,
        r.meanDepth.toFixed(4),
        r.medianDepth,
        r.breadth1x.toFixed(2),
        r.breadth10x.toFixed(2),
        r.breadth20x.toFixed(2),
        r.breadth30x.toFixed(2),
        r.breadthTarget.toFixed(2),
      ]),
      ",",
    );

    const stem = safeOutputStem(bamFile.name, /\.bam$/i, "coverage");
    const seconds = Number(((performance.now() - started) / 1000).toFixed(3));
    const inputNames = [bamFile.name, baiFile?.name, targetFile?.name].filter(Boolean).join(", ");
    const provenance = buildProvenanceReport({
      app: "coverage-qc",
      version: packageJson.version,
      inputName: inputNames,
      parameters: {
        minMapq: params.minMapq,
        targetDepth: params.targetDepth,
        excludeDups,
      },
      summary: {
        totalReads: result.totalReads,
        mappedReads: result.mappedReads,
        unmappedReads: result.unmappedReads,
        duplicateReads: result.duplicateReads,
        meanMapq: Number(result.meanMapq.toFixed(2)),
        meanDepth: Number(result.meanDepth.toFixed(4)),
        medianDepth: result.medianDepth,
        breadth1x: Number(result.breadth1x.toFixed(2)),
        breadth5x: Number(result.breadth5x.toFixed(2)),
        breadth10x: Number(result.breadth10x.toFixed(2)),
        breadth20x: Number(result.breadth20x.toFixed(2)),
        breadth30x: Number(result.breadth30x.toFixed(2)),
        breadth50x: Number(result.breadth50x.toFixed(2)),
        targetDepth: result.targetDepth,
        breadthTarget: Number(result.breadthTarget.toFixed(2)),
        hasTargets: result.hasTargets,
        hasIndex: result.hasIndex,
        usedBaiTargetedScan: result.usedBaiTargetedScan,
        qcScope: result.qcScope,
        targetCount: result.perTarget.length,
        contigCount: result.perContig.length,
        truncated: result.truncated,
        warnings: result.warnings,
        seconds,
      },
    });

    const encoder = new TextEncoder();
    const outputs = [
      { name: `${stem}_coverage.csv`, bytes: encoder.encode(csvText) },
      { name: `${stem}_coverage_summary.json`, bytes: encoder.encode(`${JSON.stringify(provenance, null, 2)}\n`) },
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
  const syn = generateSyntheticBamCoverage();
  const result = await analyzeBamCoverage(syn.bam.bytes, {
    baiSource: syn.bai.bytes,
    bedSource: new TextEncoder().encode(syn.bed.text),
    targetDepth: 20,
  });
  if (result.perTarget.length !== 3 || !result.usedBaiTargetedScan || Math.abs(result.meanDepth - syn.truth.targetMeanDepth) > 0.1) {
    throw new Error("Coverage QC self-check failed: synthetic BAM+BAI metrics mismatch.");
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
      mappedReads: result.mappedReads,
      targetCount: result.perTarget.length,
      meanDepth: Number(result.meanDepth.toFixed(2)),
      breadthTarget: Number(result.breadthTarget.toFixed(2)),
      usedBaiTargetedScan: result.usedBaiTargetedScan,
    },
  };
}
