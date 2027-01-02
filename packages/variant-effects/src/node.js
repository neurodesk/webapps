// Node command-line interface for @neurodesk/variant-effects.
import { linkSync } from "node:fs";
import {
  assertOutputDirNotInputFile,
  assertPlainOptions,
  logWarnings,
  parseBooleanOption,
  parseStringOption,
  validateCacheDir,
} from "@neurodesk/node-drivers/cli";
import {
  claimOutputDirectory,
  readInputAsFile,
  safeOutputStem,
  writeStagedOutputs,
} from "@neurodesk/node-drivers/output-dir";
import { generateSyntheticVariantEffects } from "@neurodesk/genomics-core/fixtures-wave3";
import { buildProvenanceReport } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { analyzeVariantEffects } from "@neurodesk/genomics-core/variants-effects";
import packageJson from "../package.json" with { type: "json" };

const ALLOWED_OPTION_KEYS = new Set(["impact", "gene", "all-transcripts", "pass-only", "include-unfiltered", "offline"]);
const IMPACTS = ["ALL", "HIGH_MODERATE", "HIGH", "MODERATE", "LOW", "MODIFIER"];

export function parseCliOptions(values = {}) {
  const opts = assertPlainOptions(values, ALLOWED_OPTION_KEYS, { prefixFlag: true, typeError: true });
  const impactFilter = parseStringOption(opts, "impact", {
    defaultValue: "ALL",
    allowed: IMPACTS,
    caseInsensitive: true,
  });
  const geneQuery = parseStringOption(opts, "gene", { defaultValue: "" });
  const pickWorst = !parseBooleanOption(opts, "all-transcripts", false);
  const passOnly = parseBooleanOption(opts, "pass-only", false);
  const includeUnfiltered = parseBooleanOption(opts, "include-unfiltered", false);
  if (includeUnfiltered && !passOnly) {
    throw new Error("Option --include-unfiltered requires --pass-only.");
  }
  parseBooleanOption(opts, "offline", false);
  return { impactFilter, geneQuery, pickWorst, passOnly, includeUnfiltered };
}

export async function runVariantEffects({
  input,
  outputDir,
  options = {},
  onLog = () => {},
  linkFn = linkSync,
  maxExport = Infinity,
} = {}) {
  const params = parseCliOptions(options);
  assertOutputDirNotInputFile(outputDir);
  const inputFile = await readInputAsFile(input, { label: "Annotated VCF input", lazy: true });

  const claim = await claimOutputDirectory(outputDir);
  let succeeded = false;
  try {
    const started = performance.now();
    // Export every matched annotation (no silent 100k truncation); still detect and warn if maxExport is bounded.
    const result = await analyzeVariantEffects(inputFile, { ...params, maxExport });
    const exportedCount = result.records.length;
    const exportTruncated = result.matchedCount > exportedCount;
    const warnings = [...(result.warnings || [])];
    if (exportTruncated) {
      warnings.push(
        `CSV export truncated at ${exportedCount.toLocaleString()} of ${result.matchedCount.toLocaleString()} matched annotations.`,
      );
    }
    logWarnings(warnings, onLog);
    onLog(
      `${inputFile.name}: ${result.matchedCount.toLocaleString()} annotations across ${result.annotatedVariants.toLocaleString()} / ${result.totalVariants.toLocaleString()} variants (${result.annotationSource})`,
    );

    const stem = safeOutputStem(inputFile.name, /\.vcf(?:\.gz)?$/i, "variants");
    const csvText = serializeDelimited(
      ["chrom", "pos", "id", "ref", "alt", "allele", "filter", "source", "impact", "consequence", "gene", "feature", "biotype", "hgvsc", "hgvsp", "af"],
      result.records.map((r) => [
        r.chrom,
        r.pos,
        r.id,
        r.ref,
        r.alt,
        r.allele ?? "",
        r.filter,
        r.source,
        r.impact,
        r.consequence,
        r.gene,
        r.feature,
        r.biotype,
        r.hgvsc,
        r.hgvsp,
        r.af ?? "",
      ]),
      ",",
    );

    const seconds = Number(((performance.now() - started) / 1000).toFixed(3));
    const provenance = buildProvenanceReport({
      app: "variant-effects",
      version: packageJson.version,
      inputName: inputFile.name,
      parameters: params,
      summary: {
        annotationSource: result.annotationSource,
        totalVariants: result.totalVariants,
        annotatedVariants: result.annotatedVariants,
        unannotatedVariants: result.unannotatedVariants,
        matchedCount: result.matchedCount,
        exportedCount,
        exportTruncated,
        impactCounts: result.impactCounts,
        consequences: result.consequences,
        topGenes: result.topGenes.slice(0, 10),
        truncated: result.truncated,
        warnings,
        seconds,
      },
    });

    const encoder = new TextEncoder();
    const outputs = [
      { name: `${stem}_effects.csv`, bytes: encoder.encode(csvText) },
      { name: `${stem}_effects_summary.json`, bytes: encoder.encode(`${JSON.stringify(provenance, null, 2)}\n`) },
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
  const syn = generateSyntheticVariantEffects();
  const result = await analyzeVariantEffects(syn.vcfGz.bytes, { pickWorst: true });
  if (result.totalVariants !== syn.truth.totalVariants || result.impactCounts.HIGH !== syn.truth.high) {
    throw new Error("Variant Effects self-check failed: synthetic VEP metrics mismatch.");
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
      totalVariants: result.totalVariants,
      highImpact: result.impactCounts.HIGH,
      annotationSource: result.annotationSource,
    },
  };
}
