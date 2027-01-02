// Node command-line interface for @neurodesk/expression-de.
import { linkSync } from "node:fs";
import {
  assertOutputDirNotInputFile,
  assertPlainOptions,
  csvTextCell,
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
import { analyzeDifferentialExpression } from "@neurodesk/genomics-core/de";
import { generateSyntheticExpressionDe } from "@neurodesk/genomics-core/fixtures-wave4";
import { buildProvenanceReport } from "@neurodesk/genomics-core/report";
import packageJson from "../package.json" with { type: "json" };

const ALLOWED_OPTION_KEYS = new Set([
  "norm",
  "fdr",
  "lfc",
  "min-count",
  "group-col",
  "control",
  "treated",
  "offline",
]);

export function parseCliOptions(values = {}) {
  const opts = assertPlainOptions(values, ALLOWED_OPTION_KEYS, { prefixFlag: true, typeError: true });
  const normalization = parseStringOption(opts, "norm", {
    defaultValue: "median-of-ratios",
    allowed: ["median-of-ratios", "cpm"],
    caseInsensitive: true,
  });
  const fdrThreshold = parseNumericOption(opts, "fdr", { defaultValue: 0.05, min: 0.0001, max: 0.5 });
  const lfcThreshold = parseNumericOption(opts, "lfc", { defaultValue: 1.0, min: 0, max: 10 });
  const minTotalCount = parseNumericOption(opts, "min-count", { defaultValue: 10, min: 0, max: 1_000_000, integer: true });
  const groupColumn = parseStringOption(opts, "group-col", { defaultValue: "" });
  const controlGroup = parseStringOption(opts, "control", { defaultValue: "" });
  const treatedGroup = parseStringOption(opts, "treated", { defaultValue: "" });
  parseBooleanOption(opts, "offline", false);
  return { normalization, fdrThreshold, lfcThreshold, minTotalCount, groupColumn, controlGroup, treatedGroup };
}

function buildDeCsv(result) {
  const header = "gene,baseMean,log2FoldChange,lfcSE,stat,pvalue,padj,direction";
  const rows = result.genes.map((g) => [
    csvTextCell(g.gene),
    g.baseMean.toFixed(4),
    g.log2FoldChange.toFixed(6),
    g.lfcSE.toFixed(6),
    g.stat.toFixed(6),
    g.pvalue.toExponential(6),
    g.padj.toExponential(6),
    csvTextCell(g.direction),
  ].join(","));
  return `${[header, ...rows].join("\n")}\n`;
}

export async function runExpressionDe({
  countsPath,
  designPath,
  outputDir,
  options = {},
  onLog = () => {},
  linkFn = linkSync,
} = {}) {
  const params = parseCliOptions(options);
  assertOutputDirNotInputFile(outputDir);
  const countsFile = await readInputAsFile(countsPath, { label: "Counts matrix", lazy: false });
  const designFile = await readInputAsFile(designPath, { label: "Design table", lazy: false });

  const claim = await claimOutputDirectory(outputDir);
  let succeeded = false;
  try {
    const started = performance.now();
    const result = await analyzeDifferentialExpression(countsFile, designFile, params);
    logWarnings(result.warnings, onLog);
    onLog(
      `${result.contrastLabel}: ${result.testedGeneCount} tested genes (${result.upRegulated} up, ${result.downRegulated} down at FDR<=${params.fdrThreshold}, |LFC|>=${params.lfcThreshold})`,
    );

    const stem = safeOutputStem(countsFile.name, /\.(?:tsv|csv|txt)(?:\.gz)?$/i, "expression_de");
    const csvText = buildDeCsv(result);

    const seconds = Number(((performance.now() - started) / 1000).toFixed(3));
    const provenance = buildProvenanceReport({
      app: "expression-de",
      version: packageJson.version,
      inputName: `${countsFile.name} + ${designFile.name}`,
      parameters: params,
      summary: {
        contrastLabel: result.contrastLabel,
        normalization: result.normalization,
        groupColumn: result.groupColumn,
        controlGroup: result.controlGroup,
        treatedGroup: result.treatedGroup,
        totalInputGenes: result.totalInputGenes,
        testedGeneCount: result.testedGeneCount,
        filteredLowCount: result.filteredLowCount,
        upRegulated: result.upRegulated,
        downRegulated: result.downRegulated,
        priorDf: Number.isFinite(result.priorDf) ? Number(result.priorDf.toFixed(4)) : null,
        priorVar: Number(result.priorVar.toFixed(6)),
        dfTotal: result.dfTotal,
        samples: result.samples,
        topGenes: result.genes.slice(0, 20),
        warnings: result.warnings,
        seconds,
      },
    });

    const encoder = new TextEncoder();
    const outputs = [
      { name: `${stem}_de_results.csv`, bytes: encoder.encode(csvText) },
      { name: `${stem}_de_summary.json`, bytes: encoder.encode(`${JSON.stringify(provenance, null, 2)}\n`) },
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
  const syn = generateSyntheticExpressionDe();
  const result = await analyzeDifferentialExpression(syn.counts.text, syn.design.text, {
    fdrThreshold: 0.05,
    lfcThreshold: 1.0,
  });
  if (result.upRegulated < 5 || result.downRegulated < 5 || !Number.isFinite(result.priorVar)) {
    throw new Error("Expression DE self-check failed: synthetic DE metrics mismatch.");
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
      testedGeneCount: result.testedGeneCount,
      upRegulated: result.upRegulated,
      downRegulated: result.downRegulated,
      priorDf: Number.isFinite(result.priorDf) ? Number(result.priorDf.toFixed(3)) : null,
    },
  };
}
