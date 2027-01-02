// Node command-line interface for @neurodesk/plasmid-verify.
import { linkSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
  assertDistinctPaths,
  assertOutputDirNotInputFile,
  assertPlainOptions,
  csvTextCell,
  logWarnings,
  parseBooleanOption,
  parseNumericOption,
  validateCacheDir,
} from "@neurodesk/node-drivers/cli";
import {
  claimOutputDirectory,
  readInputAsFile,
  safeOutputStem,
  writeStagedOutputs,
} from "@neurodesk/node-drivers/output-dir";
import { generateSyntheticPlasmidVerify } from "@neurodesk/genomics-core/fixtures-wave4";
import { verifyPlasmidReads } from "@neurodesk/genomics-core/mapper";
import { buildProvenanceReport } from "@neurodesk/genomics-core/report";
import packageJson from "../package.json" with { type: "json" };

const ALLOWED_OPTION_KEYS = new Set(["min-depth", "min-alt-fraction", "linear", "offline"]);
const READ_ONLY_EXT_RE = /\.(?:fastq|fq|ab1)(?:\.gz)?$/i;

export function parseCliOptions(values = {}) {
  const opts = assertPlainOptions(values, ALLOWED_OPTION_KEYS, { prefixFlag: true, typeError: true });
  const minDepth = parseNumericOption(opts, "min-depth", { defaultValue: 3, min: 1, max: 100, integer: true });
  const minAltFraction = parseNumericOption(opts, "min-alt-fraction", { defaultValue: 0.25, min: 0.05, max: 1.0 });
  const circular = !parseBooleanOption(opts, "linear", false);
  parseBooleanOption(opts, "offline", false);
  return { minDepth, minAltFraction, circular };
}

function buildVariantsCsv(result) {
  const header = "plasmid,pos_1based,type,ref,alt,depth,alt_count,alt_fraction,features";
  const rows = result.variants.map((v) => [
    csvTextCell(result.plasmidName),
    String(v.pos),
    csvTextCell(v.type),
    csvTextCell(v.ref),
    csvTextCell(v.alt),
    String(v.depth),
    String(v.altCount),
    v.altFraction.toFixed(4),
    csvTextCell(v.features.join(";")),
  ].join(","));
  return `${[header, ...rows].join("\n")}\n`;
}

export async function runPlasmidVerify({
  readPaths,
  referencePath,
  outputDir,
  options = {},
  onLog = () => {},
  linkFn = linkSync,
} = {}) {
  const params = parseCliOptions(options);
  assertOutputDirNotInputFile(outputDir);
  if (!Array.isArray(readPaths) || readPaths.length === 0) {
    throw new Error("Provide at least one FASTQ, FASTA, or AB1 read file.");
  }
  assertDistinctPaths(readPaths, "Read file");
  if (typeof referencePath === "string" && READ_ONLY_EXT_RE.test(basename(referencePath))) {
    throw new Error(
      `Plasmid reference '${referencePath}' looks like a FASTQ/AB1 read file. Pass READS... REFERENCE OUTPUT_DIR in order.`,
    );
  }
  const resolvedRef = resolve(String(referencePath || ""));
  if (readPaths.some((p) => resolve(String(p)) === resolvedRef)) {
    throw new Error(`Plasmid reference '${referencePath}' cannot also be passed as a read file.`);
  }

  const refFile = await readInputAsFile(referencePath, { label: "Plasmid reference", lazy: false });
  const readFiles = [];
  for (const path of readPaths) {
    readFiles.push(await readInputAsFile(path, { label: "Read file", lazy: true }));
  }

  const claim = await claimOutputDirectory(outputDir);
  let succeeded = false;
  try {
    const started = performance.now();
    const result = await verifyPlasmidReads(refFile, readFiles, {
      ...params,
      onProgress: (_fraction, message) => {
        if (message) onLog(message);
      },
    });
    logWarnings(result.warnings, onLog);
    onLog(
      `${result.plasmidName} (${result.length} bp): ${result.verdict} (${result.variants.length} discrepancies, ${result.dropoutRegions.length} low-depth gap(s), covered >=${params.minDepth}x ${result.coveredMinDepthPct.toFixed(1)}%)`,
    );

    const stem = safeOutputStem(
      result.plasmidName || refFile.name,
      /\.(?:gb|gbk|gbff|fasta|fa|fna)(?:\.gz)?$/i,
      "plasmid",
    );
    const csvText = buildVariantsCsv(result);

    const seconds = Number(((performance.now() - started) / 1000).toFixed(3));
    const provenance = buildProvenanceReport({
      app: "plasmid-verify",
      version: packageJson.version,
      inputName: `${refFile.name} <- ${readFiles.map((f) => f.name).join(", ")}`,
      parameters: params,
      summary: {
        plasmidName: result.plasmidName,
        length: result.length,
        circular: result.circular,
        verdict: result.verdict,
        totalReads: result.totalReads,
        mappedReads: result.mappedReads,
        originSpanningReads: result.originSpanningReads,
        breadth1x: Number(result.breadth1x.toFixed(2)),
        coveredMinDepthPct: Number(result.coveredMinDepthPct.toFixed(2)),
        meanDepth: Number(result.meanDepth.toFixed(2)),
        maxDepth: result.maxDepth,
        consensusLength: result.consensusLength,
        consensusMatchesRef: result.consensusMatchesRef,
        variantCount: result.variants.length,
        dropoutCount: result.dropoutRegions.length,
        variants: result.variants,
        dropoutRegions: result.dropoutRegions,
        warnings: result.warnings,
        seconds,
      },
    });

    const encoder = new TextEncoder();
    const outputs = [
      { name: `${stem}_consensus.fasta`, bytes: encoder.encode(result.consensusFasta) },
      { name: `${stem}_discrepancies.vcf`, bytes: encoder.encode(result.variantsVcf) },
      { name: `${stem}_discrepancies.csv`, bytes: encoder.encode(csvText) },
      { name: `${stem}_verification_summary.json`, bytes: encoder.encode(`${JSON.stringify(provenance, null, 2)}\n`) },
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
  const syn = generateSyntheticPlasmidVerify();
  const result = await verifyPlasmidReads(
    new File([syn.reference.text], syn.reference.filename),
    [new File([syn.reads.text], syn.reads.filename)],
    { minDepth: 3, minAltFraction: 0.25, circular: true },
  );
  if (result.variants.length < 2 || result.originSpanningReads < 1) {
    throw new Error("Plasmid Verify self-check failed: synthetic plasmid discrepancies mismatch.");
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
      plasmidName: result.plasmidName,
      length: result.length,
      verdict: result.verdict,
      variantCount: result.variants.length,
      originSpanningReads: result.originSpanningReads,
    },
  };
}
