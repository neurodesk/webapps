// Node command-line interface for @neurodesk/vcf-inspect.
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
import { generateSyntheticVcf } from "@neurodesk/genomics-core/fixtures";
import { buildProvenanceReport } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { analyzeVcf, buildFilteredVcf, classifyAllele, extractFormatDepth, parseInfoField } from "@neurodesk/genomics-core/vcf";
import packageJson from "../package.json" with { type: "json" };

const ALLOWED_OPTION_KEYS = new Set([
  "pass-only",
  "all",
  "include-unfiltered",
  "min-qual",
  "min-depth",
  "chrom",
  "max-records",
  "offline",
]);

export function parseCliOptions(values = {}) {
  const opts = assertPlainOptions(values, ALLOWED_OPTION_KEYS, { prefixFlag: true, typeError: true });
  const explicitPassOnly = parseBooleanOption(opts, "pass-only", false);
  const all = parseBooleanOption(opts, "all", false);
  if (explicitPassOnly && all) {
    throw new Error("Options --pass-only and --all cannot be used together.");
  }
  const passOnly = !all;
  const includeUnfiltered = parseBooleanOption(opts, "include-unfiltered", false);
  const rawMinQual = parseNumericOption(opts, "min-qual", { defaultValue: null, min: 0, max: 1e9 });
  const rawMinDepth = parseNumericOption(opts, "min-depth", { defaultValue: null, min: 0, max: 1e9 });
  // Match browser semantics (apps/vcf-inspect/src/main.js): 0 disables the threshold so missing QUAL/DP records stay included.
  const minQual = rawMinQual !== null && rawMinQual > 0 ? rawMinQual : null;
  const minDepth = rawMinDepth !== null && rawMinDepth > 0 ? rawMinDepth : null;
  const chrom = parseStringOption(opts, "chrom", { defaultValue: "" });
  const maxRecords = parseNumericOption(opts, "max-records", { defaultValue: 500_000, min: 1, max: 5_000_000, integer: true });
  parseBooleanOption(opts, "offline", false);
  return { passOnly, includeUnfiltered, minQual, minDepth, chrom, maxRecords };
}

function buildExportTsv(result) {
  const rows = [];
  for (const line of result.filteredLines) {
    const cols = line.split("\t");
    const chrom = cols[0];
    const pos = cols[1];
    const id = cols[2];
    const ref = cols[3];
    const alt = cols[4];
    const qual = cols[5];
    const filter = cols[6];
    const infoMap = parseInfoField(cols[7]);
    const infoDp = infoMap.DP !== undefined && infoMap.DP !== "." ? Number(infoMap.DP) : NaN;
    const formatDp = cols.length >= 10 ? extractFormatDepth(cols[8], cols.slice(9)) : null;
    const dp = Number.isFinite(infoDp) && infoDp >= 0 ? infoDp : (formatDp ?? ".");
    const af = infoMap.AF !== undefined ? String(infoMap.AF).split(",")[0] : ".";
    rows.push([chrom, pos, id, ref, alt, classifyAllele(ref, alt.split(",")[0]), qual, filter, dp, af]);
  }
  return serializeDelimited(
    ["CHROM", "POS", "ID", "REF", "ALT", "TYPE", "QUAL", "FILTER", "DP", "AF"],
    rows,
    "\t",
  );
}

export async function runVcfInspect({
  input,
  outputDir,
  options = {},
  onLog = () => {},
  linkFn = linkSync,
} = {}) {
  const params = parseCliOptions(options);
  assertOutputDirNotInputFile(outputDir);
  const inputFile = await readInputAsFile(input, { label: "VCF input", lazy: true });

  const claim = await claimOutputDirectory(outputDir);
  let succeeded = false;
  try {
    const started = performance.now();
    const result = await analyzeVcf(inputFile, params);
    logWarnings(result.warnings, onLog);
    const tstv = result.tsTvRatio === null ? "n/a" : result.tsTvRatio.toFixed(2);
    onLog(`${inputFile.name}: ${result.matchedRecords.toLocaleString()} / ${result.totalRecords.toLocaleString()} variants matched, Ts/Tv ${tstv}`);

    const stem = safeOutputStem(inputFile.name, /\.vcf(?:\.gz)?$/i, "variants");
    const seconds = Number(((performance.now() - started) / 1000).toFixed(3));
    const provenance = buildProvenanceReport({
      app: "vcf-inspect",
      version: packageJson.version,
      inputName: inputFile.name,
      parameters: params,
      summary: {
        totalRecords: result.totalRecords,
        matchedRecords: result.matchedRecords,
        exportedRecords: result.exportedRecords,
        truncatedByLimit: result.truncatedByLimit,
        exportTruncated: result.exportTruncated,
        passRecords: result.passRecords,
        unfilteredRecords: result.unfilteredRecords,
        multiallelicRecords: result.multiallelicRecords,
        transitions: result.transitions,
        transversions: result.transversions,
        tsTvRatio: result.tsTvRatio,
        typeCounts: result.typeCounts,
        sampleCount: result.sampleCount,
        samples: result.samples,
        warnings: result.warnings,
        seconds,
      },
    });

    const encoder = new TextEncoder();
    const outputs = [
      { name: `${stem}_filtered.vcf`, bytes: encoder.encode(buildFilteredVcf(result)) },
      { name: `${stem}_variants.tsv`, bytes: encoder.encode(buildExportTsv(result)) },
      { name: `${stem}_summary.json`, bytes: encoder.encode(`${JSON.stringify(provenance, null, 2)}\n`) },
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
  const { bgzf } = generateSyntheticVcf();
  const result = await analyzeVcf(bgzf, { passOnly: true });
  if (result.totalRecords !== 12 || result.matchedRecords !== 11 || result.tsTvRatio === null) {
    throw new Error("VCF Inspector self-check failed: synthetic VCF metrics mismatch.");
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
      totalRecords: result.totalRecords,
      matchedRecords: result.matchedRecords,
      tsTvRatio: Number(result.tsTvRatio.toFixed(3)),
    },
  };
}
