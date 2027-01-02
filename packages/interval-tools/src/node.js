// Node command-line interface for @neurodesk/interval-tools.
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
import { generateSyntheticIntervals } from "@neurodesk/genomics-core/fixtures-wave2";
import {
  complementIntervals,
  computeJaccard,
  harmonizeChromBounds,
  harmonizeTrackChroms,
  intersectIntervals,
  mergeIntervals,
  parseGenomeBounds,
  parseIntervalFile,
  serializeBed,
  subtractIntervals,
  summarizeIntervalsByChrom,
} from "@neurodesk/genomics-core/intervals";
import { readBoundedText } from "@neurodesk/genomics-core/io";
import { buildProvenanceReport } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import packageJson from "../package.json" with { type: "json" };

const ALLOWED_OPTION_KEYS = new Set(["op", "strand-specific", "merge-distance", "min-overlap", "offline"]);
const OPERATIONS = ["intersect", "merge", "subtract", "complement", "jaccard"];

export function parseCliOptions(values = {}) {
  const opts = assertPlainOptions(values, ALLOWED_OPTION_KEYS, { prefixFlag: true, typeError: true });
  const operation = parseStringOption(opts, "op", {
    defaultValue: "intersect",
    allowed: OPERATIONS,
    caseInsensitive: true,
  });
  const strandSpecific = parseBooleanOption(opts, "strand-specific", false);
  const mergeDistance = parseNumericOption(opts, "merge-distance", {
    defaultValue: 0,
    min: 0,
    max: 100_000_000,
    integer: true,
  });
  const minOverlapBp = parseNumericOption(opts, "min-overlap", {
    defaultValue: 1,
    min: 1,
    max: 100_000_000,
    integer: true,
  });
  parseBooleanOption(opts, "offline", false);
  return { operation, strandSpecific, mergeDistance, minOverlapBp };
}

export async function runIntervalTools({
  trackA,
  trackB = null,
  outputDir,
  options = {},
  onLog = () => {},
  linkFn = linkSync,
} = {}) {
  const params = parseCliOptions(options);
  assertOutputDirNotInputFile(outputDir);
  const needsB = params.operation === "intersect" || params.operation === "subtract" || params.operation === "jaccard";
  if (needsB && !trackB) {
    throw new Error(`Operation "${params.operation}" requires Track B. Provide a second BED/GFF3 file or choose --op merge/complement.`);
  }
  if (params.operation === "merge" && trackB) {
    throw new Error('Operation "merge" accepts only Track A and an output directory.');
  }

  // Empty BED/GFF3 tracks are valid interval sets (e.g., subtracting an empty Track B returns Track A).
  const fileA = await readInputAsFile(trackA, { label: "Track A", allowEmpty: true, lazy: true });
  const fileB = trackB
    ? await readInputAsFile(trackB, { label: "Track B / genome file", allowEmpty: needsB, lazy: true })
    : null;

  const claim = await claimOutputDirectory(outputDir);
  let succeeded = false;
  try {
    const started = performance.now();
    const parsedA = await parseIntervalFile(fileA);
    const warnings = [...(parsedA.warnings || [])];
    if (parsedA.intervals.length === 0) warnings.push(`${fileA.name} contains 0 valid intervals.`);

    let parsedB = null;
    let genomeBounds = null;
    if (needsB) {
      parsedB = await parseIntervalFile(fileB);
      warnings.push(...(parsedB.warnings || []));
      if (parsedB.intervals.length === 0) warnings.push(`${fileB.name} contains 0 valid intervals.`);
    } else if (params.operation === "complement" && fileB) {
      if (/\.(?:genome|fai|sizes|txt)(?:\.gz)?$/i.test(fileB.name)) {
        const bText = await readBoundedText(fileB);
        const allowFai = /\.fai(?:\.gz)?$/i.test(fileB.name);
        const parsedBounds = parseGenomeBounds(bText, { allowFai });
        if (Object.keys(parsedBounds).length > 0) {
          genomeBounds = parsedBounds;
        } else {
          warnings.push(`Ignored ${fileB.name} for Complement (not a valid 2-column .genome/.sizes or 5-column .fai file); using observed feature spans.`);
        }
      } else {
        warnings.push(`Ignored ${fileB.name} for Complement (expected a .genome, .sizes, or .fai chromosome sizes file); using observed feature spans.`);
      }
    }

    let trackBIntervals = parsedB ? parsedB.intervals : [];
    if (needsB && parsedA.intervals.length > 0 && trackBIntervals.length > 0) {
      const harmonized = harmonizeTrackChroms(parsedA.intervals, trackBIntervals);
      trackBIntervals = harmonized.trackB;
      warnings.push(...harmonized.warnings);
    }

    let intervals = [];
    let jaccard = null;
    let truncatedOutput = false;
    if (params.operation === "merge") {
      intervals = mergeIntervals(parsedA.intervals, { mergeDistance: params.mergeDistance, strandSpecific: params.strandSpecific });
    } else if (params.operation === "complement") {
      let effectiveBounds = parsedA.chromBounds;
      if (!genomeBounds) {
        warnings.push("Complement computed over observed spans (0 to each contig's maximum feature end). Supply a 2-column .genome/.fai file for full chromosome lengths.");
      } else {
        const harmonizedBounds = harmonizeChromBounds(parsedA.intervals, genomeBounds);
        effectiveBounds = harmonizedBounds.chromBounds;
        warnings.push(...harmonizedBounds.warnings);
      }
      intervals = complementIntervals(parsedA.intervals, { chromBounds: effectiveBounds, matchChrPrefix: false });
    } else if (params.operation === "subtract") {
      intervals = subtractIntervals(parsedA.intervals, trackBIntervals, { strandSpecific: params.strandSpecific });
      jaccard = computeJaccard(parsedA.intervals, trackBIntervals, { strandSpecific: params.strandSpecific, maxOutput: 0 });
    } else if (params.operation === "jaccard") {
      jaccard = computeJaccard(parsedA.intervals, trackBIntervals, {
        strandSpecific: params.strandSpecific,
        maxOutput: 250_000,
        onTruncate: (cap) => {
          truncatedOutput = true;
          warnings.push(`Jaccard intersection BED exceeded ${cap.toLocaleString()} intervals; BED export capped while Jaccard statistics remain exact.`);
        },
      });
      intervals = jaccard.intersections;
    } else {
      intervals = intersectIntervals(parsedA.intervals, trackBIntervals, {
        strandSpecific: params.strandSpecific,
        minOverlapBp: params.minOverlapBp,
        onTruncate: (cap) => {
          truncatedOutput = true;
          warnings.push(`Intersection exceeded ${cap.toLocaleString()} intervals; output capped.`);
        },
      });
      jaccard = computeJaccard(parsedA.intervals, trackBIntervals, { strandSpecific: params.strandSpecific, maxOutput: 0 });
    }

    logWarnings(warnings, onLog);
    const byChrom = summarizeIntervalsByChrom(
      parsedA.intervals,
      parsedB ? trackBIntervals : [],
      intervals,
      { strandSpecific: params.strandSpecific },
    );
    const totalResultBp = intervals.reduce((sum, iv) => sum + (iv.end - iv.start), 0);
    onLog(`${params.operation}: ${intervals.length.toLocaleString()} result intervals (${totalResultBp.toLocaleString()} bp)`);

    const stem = safeOutputStem(fileA.name, /\.(?:bed|gff3?|gtf)(?:\.gz)?$/i, "intervals");
    const bedText = serializeBed(intervals, { includeEmptyHeader: true });
    const chromCsv = serializeDelimited(
      ["chrom", "countA", "bpA", "countB", "bpB", "countResult", "bpResult", "jaccard"],
      byChrom.map((c) => [
        c.chrom,
        c.countA,
        c.bpA,
        c.countB,
        c.bpB,
        c.countResult,
        c.bpResult,
        c.jaccard !== null ? c.jaccard.toFixed(6) : "",
      ]),
      ",",
    );

    const seconds = Number(((performance.now() - started) / 1000).toFixed(3));
    const provenance = buildProvenanceReport({
      app: "interval-tools",
      version: packageJson.version,
      inputName: fileB ? `${fileA.name}, ${fileB.name}` : fileA.name,
      parameters: params,
      summary: {
        operation: params.operation,
        trackACount: parsedA.intervals.length,
        trackBCount: parsedB ? parsedB.intervals.length : 0,
        resultCount: intervals.length,
        totalResultBp,
        intersectionBp: jaccard?.intersectionBp ?? null,
        unionBp: jaccard?.unionBp ?? null,
        jaccard: jaccard ? Number(jaccard.jaccard.toFixed(6)) : null,
        nIntersections: jaccard?.nIntersections ?? null,
        chromCount: byChrom.length,
        truncatedOutput,
        warnings,
        seconds,
      },
    });

    const encoder = new TextEncoder();
    const outputs = [
      { name: `${stem}_${params.operation}.bed`, bytes: encoder.encode(bedText) },
      { name: `${stem}_${params.operation}_by_chrom.csv`, bytes: encoder.encode(chromCsv) },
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
  const syn = generateSyntheticIntervals();
  const parsedA = await parseIntervalFile(new File([syn.trackA.text], syn.trackA.name));
  const parsedB = await parseIntervalFile(new File([syn.trackB.text], syn.trackB.name));
  const jaccard = computeJaccard(parsedA.intervals, parsedB.intervals);
  if (jaccard.intersectionBp !== syn.truth.intersectionBp || jaccard.unionBp !== syn.truth.unionBp) {
    throw new Error("Interval Tools self-check failed: synthetic Jaccard metrics mismatch.");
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
      intersectionBp: jaccard.intersectionBp,
      unionBp: jaccard.unionBp,
      jaccard: Number(jaccard.jaccard.toFixed(6)),
    },
  };
}
