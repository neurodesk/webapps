// Node command-line interface for @neurodesk/read-mapper.
import { linkSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
  assertDistinctPaths,
  assertOutputDirNotInputFile,
  assertPlainOptions,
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
import { generateSyntheticReadMapper } from "@neurodesk/genomics-core/fixtures-wave4";
import { mapReadsToReference } from "@neurodesk/genomics-core/mapper";
import { buildProvenanceReport } from "@neurodesk/genomics-core/report";
import packageJson from "../package.json" with { type: "json" };

const ALLOWED_OPTION_KEYS = new Set(["k", "w", "min-mapq", "circular", "offline"]);
const READ_ONLY_EXT_RE = /\.(?:fastq|fq|ab1)(?:\.gz)?$/i;

export function parseCliOptions(values = {}) {
  const opts = assertPlainOptions(values, ALLOWED_OPTION_KEYS, { prefixFlag: true, typeError: true });
  const k = parseNumericOption(opts, "k", { defaultValue: 11, min: 7, max: 15, integer: true });
  const w = parseNumericOption(opts, "w", { defaultValue: 5, min: 1, max: 15, integer: true });
  const minMapq = parseNumericOption(opts, "min-mapq", { defaultValue: 0, min: 0, max: 60, integer: true });
  const circular = parseBooleanOption(opts, "circular", false);
  parseBooleanOption(opts, "offline", false);
  return { k, w, minMapq, circular };
}

export async function runReadMapper({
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
      `Reference '${referencePath}' looks like a FASTQ/AB1 read file. Pass READS... REFERENCE OUTPUT_DIR in order.`,
    );
  }
  const resolvedRef = resolve(String(referencePath || ""));
  if (readPaths.some((p) => resolve(String(p)) === resolvedRef)) {
    throw new Error(`Reference '${referencePath}' cannot also be passed as a read file.`);
  }

  const refFile = await readInputAsFile(referencePath, { label: "Reference sequence", lazy: false });
  const readFiles = [];
  for (const path of readPaths) {
    readFiles.push(await readInputAsFile(path, { label: "Read file", lazy: true }));
  }

  const claim = await claimOutputDirectory(outputDir);
  let succeeded = false;
  try {
    const started = performance.now();
    const result = await mapReadsToReference(refFile, readFiles, {
      ...params,
      onProgress: (_fraction, message) => {
        if (message) onLog(message);
      },
    });
    logWarnings(result.warnings, onLog);
    onLog(
      `${readFiles.map((f) => f.name).join(", ")} -> ${refFile.name}: ${result.mappedReads}/${result.totalReads} mapped (${result.mappingRatePct.toFixed(1)}%), mean depth ${result.meanDepth.toFixed(2)}x`,
    );

    const stem = safeOutputStem(readFiles[0].name, /\.(?:fastq|fq|fasta|fa|fna|ab1)(?:\.gz)?$/i, "mapped");
    const seconds = Number(((performance.now() - started) / 1000).toFixed(3));
    const provenance = buildProvenanceReport({
      app: "read-mapper",
      version: packageJson.version,
      inputName: `${readFiles.map((f) => f.name).join(", ")} -> ${refFile.name}`,
      parameters: params,
      summary: {
        totalReads: result.totalReads,
        mappedReads: result.mappedReads,
        unmappedReads: result.unmappedReads,
        mappingRatePct: Number(result.mappingRatePct.toFixed(2)),
        meanMapq: Number(result.meanMapq.toFixed(2)),
        meanIdentity: Number(result.meanIdentity.toFixed(2)),
        meanDepth: Number(result.meanDepth.toFixed(3)),
        breadth1x: Number(result.breadth1x.toFixed(2)),
        breadth10x: Number(result.breadth10x.toFixed(2)),
        perContig: (result.perContig || []).map((c) => ({
          name: c.name,
          length: c.length,
          mappedReads: c.mappedReads ?? c.reads ?? 0,
          meanDepth: Number(c.meanDepth.toFixed(3)),
          breadth1x: Number(c.breadth1x.toFixed(2)),
        })),
        warnings: result.warnings,
        seconds,
      },
    });

    const encoder = new TextEncoder();
    const outputs = [
      { name: `${stem}.bam`, bytes: result.bamBytes },
      { name: `${stem}.bam.bai`, bytes: result.baiBytes },
      { name: `${stem}.sam`, bytes: encoder.encode(result.samText) },
      { name: `${stem}_mapping_summary.json`, bytes: encoder.encode(`${JSON.stringify(provenance, null, 2)}\n`) },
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
  const syn = generateSyntheticReadMapper();
  const result = await mapReadsToReference(
    new File([syn.reference.text], syn.reference.filename),
    [new File([syn.reads.text], syn.reads.filename)],
    { k: 11, w: 5, minMapq: 0 },
  );
  if (result.totalReads < 10 || result.mappingRatePct < 80 || !result.bamBytes?.byteLength || !result.baiBytes?.byteLength) {
    throw new Error("Read Mapper self-check failed: synthetic alignment metrics mismatch.");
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
      mappedReads: result.mappedReads,
      mappingRatePct: Number(result.mappingRatePct.toFixed(1)),
      bamBytes: result.bamBytes.byteLength,
    },
  };
}
