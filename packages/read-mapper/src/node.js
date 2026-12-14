// Node command-line interface for @neurodesk/read-mapper.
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
import { generateSyntheticReadMapper } from "@neurodesk/genomics-core/fixtures-wave4";
import { mapReadsToReference } from "@neurodesk/genomics-core/mapper";
import { buildProvenanceReport } from "@neurodesk/genomics-core/report";
import packageJson from "../package.json" with { type: "json" };

const ALLOWED_OPTION_KEYS = new Set(["k", "w", "min-mapq", "circular", "offline"]);

export function parseCliOptions(values = {}) {
  const opts = assertPlainOptions(values, ALLOWED_OPTION_KEYS);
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
  if (!Array.isArray(readPaths) || readPaths.length === 0) {
    throw new Error("Provide at least one FASTQ, FASTA, or AB1 read file.");
  }
  const refFile = await readInputAsFile(referencePath, { label: "Reference sequence", lazy: false });
  const readFiles = [];
  for (const path of readPaths) {
    readFiles.push(await readInputAsFile(path, { label: "Read file", lazy: false }));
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
    onLog(
      `${readFiles.map((f) => f.name).join(", ")} -> ${refFile.name}: ${result.mappedReads}/${result.totalReads} mapped (${result.mappingRatePct.toFixed(1)}%), mean depth ${result.meanDepth.toFixed(2)}x`,
    );

    const stem = safeOutputStem(refFile.name, /\.(?:fasta|fa|fna|gb|gbk|gbff)(?:\.gz)?$/i, "mapped");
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
        mappingRatePct: result.mappingRatePct,
        meanMapq: result.meanMapq,
        meanIdentity: result.meanIdentity,
        meanDepth: result.meanDepth,
        breadth1x: result.breadth1x,
        breadth10x: result.breadth10x,
        perContig: (result.perContig || []).map((c) => ({
          name: c.name,
          length: c.length,
          mappedReads: c.mappedReads ?? c.reads ?? 0,
          meanDepth: c.meanDepth,
          breadth1x: c.breadth1x,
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
    new File([syn.reference.text], syn.reference.name),
    [new File([syn.reads.text], syn.reads.name)],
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
