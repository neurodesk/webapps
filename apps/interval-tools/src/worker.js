import {
  complementIntervals,
  computeJaccard,
  intersectIntervals,
  mergeIntervals,
  parseIntervalFile,
  serializeBed,
  subtractIntervals,
  summarizeIntervalsByChrom,
} from '@neurodesk/genomics-core/intervals';

self.onmessage = async (event) => {
  const { id, fileA, fileB, options } = event.data;
  try {
    self.postMessage({ type: 'progress', id, fraction: 0.25, message: `Parsing ${fileA.name}…` });
    const parsedA = await parseIntervalFile(fileA);
    const warnings = [...(parsedA.warnings || [])];

    const op = options?.operation || 'intersect';
    const needsB = op === 'intersect' || op === 'subtract' || op === 'jaccard';
    let parsedB = null;
    if (fileB) {
      self.postMessage({ type: 'progress', id, fraction: 0.5, message: `Parsing ${fileB.name}…` });
      parsedB = await parseIntervalFile(fileB);
      warnings.push(...(parsedB.warnings || []));
    } else if (needsB) {
      throw new Error(`Operation "${op}" requires Track B. Load a second BED/GFF3 file or choose Merge/Complement.`);
    }

    const strandSpecific = Boolean(options?.strandSpecific);
    const mergeDistance = Number(options?.mergeDistance) || 0;
    const minOverlapBp = Number(options?.minOverlapBp) || 1;

    let intervals = [];
    let jaccard = null;
    if (op === 'merge') {
      intervals = mergeIntervals(parsedA.intervals, { mergeDistance, strandSpecific });
    } else if (op === 'complement') {
      intervals = complementIntervals(parsedA.intervals, { chromBounds: parsedA.chromBounds });
    } else if (op === 'subtract') {
      intervals = subtractIntervals(parsedA.intervals, parsedB.intervals, { strandSpecific });
      jaccard = computeJaccard(parsedA.intervals, parsedB.intervals, { strandSpecific });
    } else if (op === 'jaccard') {
      jaccard = computeJaccard(parsedA.intervals, parsedB.intervals, { strandSpecific });
      intervals = jaccard.intersections;
    } else {
      intervals = intersectIntervals(parsedA.intervals, parsedB.intervals, { strandSpecific, minOverlapBp });
      jaccard = computeJaccard(parsedA.intervals, parsedB.intervals, { strandSpecific });
    }

    const byChrom = summarizeIntervalsByChrom(parsedA.intervals, parsedB?.intervals || [], intervals);
    const totalResultBp = intervals.reduce((sum, iv) => sum + (iv.end - iv.start), 0);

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
        intervals: intervals.slice(0, 5000),
        bedText: serializeBed(intervals),
        truncatedTable: intervals.length > 5000,
        warnings,
      },
    });
  } catch (error) {
    self.postMessage({ type: 'error', id, message: error?.message || String(error) });
  }
};
