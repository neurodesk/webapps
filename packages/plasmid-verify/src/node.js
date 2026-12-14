// Node command-line interface for @neurodesk/plasmid-verify.
import { linkSync } from "node:fs";
import {
  assertPlainOptions,
  claimOutputDirectory,
  parseBooleanOption,
  parseNumericOption,
  readInputAsFile,
  safeOutputStem,
  validateCacheDir,
  writeStagedOutputs,
} from "@neurodesk/genomics-core/cli-io";
import { generateSyntheticPlasmidVerify } from "@neurodesk/genomics-core/fixtures-wave4";
import { verifyPlasmidReads } from "@neurodesk/genomics-core/mapper";
import { buildProvenanceReport } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import packageJson from "../package.json" with { type: "json" };

const ALLOWED_OPTION_KEYS = new Set(["min-depth", "min-alt-fraction", "linear", "offline"]);

export function parseCliOptions(values = {}) {
  const opts = assertPlainOptions(values, ALLOWED_OPTION_KEYS);
  const minDepth = parseNumericOption(opts, "min-depth", { defaultValue: 3, min: 1, max: 100, integer: true });
  const minAltFraction = parseNumericOption(opts, "min-alt-fraction", { defaultValue: 0.25, min: 0.05, max: 1.0 });
  const circular = !parseBooleanOption(opts, "linear", false);
  parseBooleanOption(opts, "offline", false);
  return { minDepth, minAltFraction, circular };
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
  if (!Array.isArray(readPaths) || readPaths.length === 0) {
    throw new Error("Provide at least one FASTQ, FASTA, or AB1 read file.");
  }
  const refFile = await readInputAsFile(referencePath, { label: "Plasmid reference", lazy: false });
  const readFiles = [];
  for (const path of readPaths) {
    readFiles.push(await readInputAsFile(path, { label: "Read file", lazy: false }));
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
    onLog(
      `${result.plasmidName} (${result.length} bp): ${result.verdict} (${result.variants.length} discrepancies, covered >=${params.minDepth}x ${result.coveredMinDepthPct.toFixed(1)}%)`,
    );

    const stem = safeOutputStem(
      result.plasmidName || refFile.name,
      /\.(?:gb|gbk|gbff|fasta|fa|fna)(?:\.gz)?$/i,
      "plasmid",
    );
    const csvText = serializeDelimited(
      ["plasmid", "pos_1based", "type", "ref", "alt", "depth", "alt_count", "alt_fraction", "features"],
      result.variants.map((v) => [
        result.plasmidName,
        v.pos,
        v.type,
        v.ref,
        v.alt,
        v.depth,
        v.altCount,
        v.altFraction.toFixed(4),
        v.features.join(";"),
      ]),
      ",",
    );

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
        breadth1x: result.breadth1x,
        coveredMinDepthPct: result.coveredMinDepthPct,
        meanDepth: result.meanDepth,
        maxDepth: result.maxDepth,
        consensusLength: result.consensusLength,
        consensusMatchesRef: result.consensusMatchesRef,
        variantCount: result.variants.length,
        lowCoverageRegions: result.lowCoverageRegions,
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
    new File([syn.reference.text], syn.reference.name),
    [new File([syn.reads.text], syn.reads.name)],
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
