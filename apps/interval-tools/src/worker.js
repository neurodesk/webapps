import { readBoundedText } from '@neurodesk/genomics-core/io';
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
} from '@neurodesk/genomics-core/intervals';

function buildLengthHistogram(intervals, bins = 16) {
  if (!intervals.length) return { minLen: 0, maxLen: 0, counts: [] };
  let minLen = Infinity;
  let maxLen = 0;
  for (const iv of intervals) {
    const l = Math.max(1, iv.end - iv.start);
    if (l < minLen) minLen = l;
    if (l > maxLen) maxLen = l;
  }
  const span = Math.max(1, maxLen - minLen + 1);
  const counts = new Array(bins).fill(0);
  for (const iv of intervals) {
    const l = Math.max(1, iv.end - iv.start);
    const b = Math.min(bins - 1, Math.floor(((l - minLen) / span) * bins));
    counts[b] += 1;
  }
  return { minLen, maxLen, counts };
}

self.onmessage = async (event) => {
  const { id, fileA, fileB, options } = event.data;
  try {
    self.postMessage({ type: 'progress', id, fraction: 0.25, message: `Parsing ${fileA.name}…` });
    const parsedA = await parseIntervalFile(fileA);
    const warnings = [...(parsedA.warnings || [])];
    if (parsedA.intervals.length === 0) {
      warnings.push(`${fileA.name} contains 0 valid intervals.`);
    }

    const op = options?.operation || 'intersect';
    const needsB = op === 'intersect' || op === 'subtract' || op === 'jaccard';
    let parsedB = null;
    let genomeBounds = null;

    if (needsB) {
      if (!fileB) {
        throw new Error(`Operation "${op}" requires Track B. Load a second BED/GFF3 file or choose Merge/Complement.`);
      }
      self.postMessage({ type: 'progress', id, fraction: 0.5, message: `Parsing ${fileB.name}…` });
      parsedB = await parseIntervalFile(fileB);
      warnings.push(...(parsedB.warnings || []));
      if (parsedB.intervals.length === 0) {
        warnings.push(`${fileB.name} contains 0 valid intervals.`);
      }
    } else if (op === 'complement' && fileB) {
      const name = fileB.name || '';
      if (/\.(?:genome|fai|sizes|txt)(?:\.gz)?$/i.test(name)) {
        const bText = await readBoundedText(fileB);
        const allowFai = /\.fai(?:\.gz)?$/i.test(name);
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

    const strandSpecific = Boolean(options?.strandSpecific);
    const mergeDistance = Number(options?.mergeDistance) || 0;
    const minOverlapBp = Number(options?.minOverlapBp) || 1;

    let trackBIntervals = parsedB ? parsedB.intervals : [];
    if (needsB && parsedA.intervals.length > 0 && trackBIntervals.length > 0) {
      const harmonized = harmonizeTrackChroms(parsedA.intervals, trackBIntervals);
      trackBIntervals = harmonized.trackB;
      warnings.push(...harmonized.warnings);
    }

    let intervals = [];
    let jaccard = null;
    let truncatedOutput = false;
    if (op === 'merge') {
      intervals = mergeIntervals(parsedA.intervals, { mergeDistance, strandSpecific });
    } else if (op === 'complement') {
      let effectiveBounds = parsedA.chromBounds;
      if (!genomeBounds) {
        warnings.push('Complement computed over observed spans (0 to each contig\'s maximum feature end). Supply a 2-column .genome/.fai file in the secondary input for full chromosome lengths.');
      } else {
        const harmonizedBounds = harmonizeChromBounds(parsedA.intervals, genomeBounds);
        effectiveBounds = harmonizedBounds.chromBounds;
        warnings.push(...harmonizedBounds.warnings);
      }
      intervals = complementIntervals(parsedA.intervals, { chromBounds: effectiveBounds, matchChrPrefix: false });
    } else if (op === 'subtract') {
      intervals = subtractIntervals(parsedA.intervals, trackBIntervals, { strandSpecific });
      jaccard = computeJaccard(parsedA.intervals, trackBIntervals, { strandSpecific, maxOutput: 0 });
    } else if (op === 'jaccard') {
      jaccard = computeJaccard(parsedA.intervals, trackBIntervals, {
        strandSpecific,
        maxOutput: 250_000,
        onTruncate: (cap) => {
          truncatedOutput = true;
          warnings.push(`Jaccard intersection BED exceeded ${cap.toLocaleString()} intervals; BED export capped while Jaccard statistics remain exact.`);
        },
      });
      intervals = jaccard.intersections;
    } else {
      intervals = intersectIntervals(parsedA.intervals, trackBIntervals, {
        strandSpecific,
        minOverlapBp,
        onTruncate: (cap) => {
          truncatedOutput = true;
          warnings.push(`Intersection exceeded ${cap.toLocaleString()} intervals; output capped to protect browser memory.`);
        },
      });
      jaccard = computeJaccard(parsedA.intervals, trackBIntervals, { strandSpecific });
    }

    const byChrom = summarizeIntervalsByChrom(
      parsedA.intervals,
      parsedB ? trackBIntervals : [],
      intervals,
      { strandSpecific },
    );
    const totalResultBp = intervals.reduce((sum, iv) => sum + (iv.end - iv.start), 0);
    const lengthHistogram = buildLengthHistogram(intervals);

    self.postMessage({
      type: 'done',
      id,
      result: {
        operation: op,
        trackACount: parsedA.intervals.length,
        trackBCount: parsedB ? parsedB.intervals.length : 0,
        resultCount: intervals.length,
        totalResultBp,
        jaccard,
        byChrom,
        lengthHistogram,
        intervals: intervals.slice(0, 5000),
        bedText: serializeBed(intervals, { includeEmptyHeader: true }),
        truncatedTable: intervals.length > 5000,
        truncatedOutput,
        warnings,
      },
    });
  } catch (error) {
    self.postMessage({ type: 'error', id, message: error?.message || String(error) });
  }
};
