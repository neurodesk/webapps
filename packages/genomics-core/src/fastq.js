import { GenomicsFormatError, streamLines } from './io.js';

export const DEFAULT_ADAPTERS = [
  { name: 'Illumina TruSeq', sequence: 'AGATCGGAAGAGC' },
  { name: 'Nextera Transposase', sequence: 'CTGTCTCTTATA' },
  { name: 'Illumina Small RNA', sequence: 'TGGAATTCTCGG' },
  { name: 'Poly-G tail', sequence: 'GGGGGGGGGGGG' },
];

export const DEFAULT_FASTQ_OPTIONS = {
  maxReads: 250000,
  maxBasePosition: 2000,
  phredOffset: 'auto',
  maxDecompressedBytes: Infinity,
  duplicateTrackingLimit: 100000,
  phredSampleReads: 1000,
  phredSampleMaxBytes: 4 * 1024 * 1024,
};

const DUPLICATION_PREFIX_LENGTH = 150;

function resolvePhredSample(minAscii, maxAscii) {
  if (minAscii < 59) return { offset: 33, ambiguous: false };
  // ASCII 64..80 overlaps valid high-Q Phred+33 (Q31..Q47, e.g. HiFi/NovaSeq) and low-Q Phred+64 (Q0..Q16).
  // Require ASCII > 80 (Q48+ in Phred+33) alongside minAscii >= 64 before locking Phred+64 confidently.
  if (minAscii >= 64 && maxAscii > 80) return { offset: 64, ambiguous: false };
  return { offset: 33, ambiguous: true };
}

function quantileFromHistogram(counts, total, q) {
  if (!total) return 0;
  const target = total * q;
  let running = 0;
  for (let i = 0; i < counts.length; i++) {
    running += counts[i];
    if (running >= target) return i;
  }
  return counts.length - 1;
}

function computeN50(lengthHistogram, totalBases) {
  if (!totalBases) return 0;
  const half = totalBases / 2;
  const entries = [...lengthHistogram.entries()].sort((a, b) => b[0] - a[0]);
  let cumulative = 0;
  for (const [len, count] of entries) {
    cumulative += len * count;
    if (cumulative >= half) return len;
  }
  return 0;
}

function evaluateModuleStatus(summary) {
  const modules = [];
  const q20 = summary.q20Rate * 100;
  const q30 = summary.q30Rate * 100;
  const minPosMedian = summary.perBaseQuality.reduce((min, bin) => Math.min(min, bin.median), Infinity);
  const perBaseStatus = minPosMedian < 20 ? 'fail' : minPosMedian < 28 ? 'warn' : 'pass';
  modules.push({
    id: 'per-base-quality',
    label: 'Per-base sequence quality',
    status: Number.isFinite(minPosMedian) ? perBaseStatus : 'warn',
    detail: `Mean Q${summary.meanQuality.toFixed(1)}, Q20 ${q20.toFixed(1)}%, Q30 ${q30.toFixed(1)}%${summary.phredAmbiguous ? ' (assumed Phred+33)' : ''}`,
  });

  const nStatus = summary.nBaseRate > 0.05 ? 'fail' : summary.nBaseRate > 0.01 ? 'warn' : 'pass';
  modules.push({
    id: 'n-content',
    label: 'Per-base N content',
    status: nStatus,
    detail: `${(summary.nBaseRate * 100).toFixed(2)}% ambiguous N bases`,
  });

  const dupPct = summary.duplicationRate * 100;
  const dupStatus = dupPct > 50 ? 'fail' : dupPct > 20 ? 'warn' : 'pass';
  const prefixNote = summary.duplicationUsedPrefix ? `, ${DUPLICATION_PREFIX_LENGTH} bp prefix` : '';
  modules.push({
    id: 'duplication',
    label: 'Sequence duplication',
    status: dupStatus,
    detail: `${dupPct.toFixed(1)}% duplicate reads (first ${summary.duplicationSampled} reads${prefixNote})`,
  });

  const maxAdapterRate = summary.adapters.reduce((max, item) => Math.max(max, item.rate), 0);
  const adapterStatus = maxAdapterRate > 0.1 ? 'fail' : maxAdapterRate > 0.02 ? 'warn' : 'pass';
  modules.push({
    id: 'adapters',
    label: 'Adapter content',
    status: adapterStatus,
    detail: `Peak adapter hit ${(maxAdapterRate * 100).toFixed(2)}%`,
  });

  const gcPct = summary.gcRate * 100;
  const gcStatus = gcPct < 20 || gcPct > 80 ? 'warn' : 'pass';
  modules.push({
    id: 'gc-content',
    label: 'Per-sequence GC content',
    status: gcStatus,
    detail: `Mean GC ${gcPct.toFixed(1)}%`,
  });

  return modules;
}

/**
 * Stream a FASTQ (or gzip/BGZF FASTQ) source and compute FastQC / NanoPlot-style
 * quality, base composition, GC, length/N50, duplication, and adapter statistics
 * in bounded memory.
 */
export async function analyzeFastq(source, options = {}) {
  const opts = { ...DEFAULT_FASTQ_OPTIONS, ...options };
  const adapters = options.adapters ?? DEFAULT_ADAPTERS;
  const signal = options.signal;
  const onProgress = options.onProgress;
  const onRawBytes = options.onRawBytes;

  const maxQ = 94;
  const maxPos = Math.max(1, Math.min(opts.maxBasePosition, 5000));
  const perPosQual = Array.from({ length: maxPos }, () => new Uint32Array(maxQ));
  const perPosBase = Array.from({ length: maxPos }, () => new Uint32Array(5)); // A, C, G, T, N
  const readMeanQualHist = new Uint32Array(maxQ);
  const readGcHist = new Uint32Array(101);
  const lengthHist = new Map();
  const adapterCounts = new Uint32Array(adapters.length);
  const seenReads = new Map();
  const topDuplicates = new Map();

  let totalReads = 0;
  let totalBases = 0;
  let totalQualitySum = 0;
  let q20Bases = 0;
  let q30Bases = 0;
  let totalA = 0;
  let totalC = 0;
  let totalG = 0;
  let totalT = 0;
  let totalN = 0;
  let minLength = Infinity;
  let maxLength = 0;
  let maxObservedPos = 0;
  let truncatedByLimit = false;
  let outOfRangeQualities = 0;
  let duplicationSampled = 0;
  let duplicateReads = 0;
  let duplicationUsedPrefix = false;

  const explicitOffset = opts.phredOffset === 64 ? 64 : opts.phredOffset === 33 ? 33 : null;
  let resolvedOffset = explicitOffset;
  let phredAmbiguous = false;
  let sampleMinAscii = 255;
  let sampleMaxAscii = 0;
  let sampleBytes = 0;
  let bufferedReads = resolvedOffset === null ? [] : null;
  const sampleLimit = Math.max(1, Math.min(opts.phredSampleReads ?? 1000, opts.maxReads));
  const sampleByteLimit = Math.max(4096, opts.phredSampleMaxBytes ?? 4 * 1024 * 1024);

  function processRead(seq, qual) {
    const len = seq.length;
    totalReads += 1;
    totalBases += len;
    if (len < minLength) minLength = len;
    if (len > maxLength) maxLength = len;
    lengthHist.set(len, (lengthHist.get(len) ?? 0) + 1);
    const cappedLen = Math.min(len, maxPos);
    if (cappedLen > maxObservedPos) maxObservedPos = cappedLen;

    let readQualSum = 0;
    let readGc = 0;
    const upper = seq.toUpperCase();

    for (let i = 0; i < len; i++) {
      const ch = upper.charCodeAt(i);
      let baseIdx = 4;
      if (ch === 65) {
        totalA += 1;
        baseIdx = 0;
      } else if (ch === 67) {
        totalC += 1;
        readGc += 1;
        baseIdx = 1;
      } else if (ch === 71) {
        totalG += 1;
        readGc += 1;
        baseIdx = 2;
      } else if (ch === 84 || ch === 85) {
        totalT += 1;
        baseIdx = 3;
      } else {
        totalN += 1;
      }

      const code = qual.charCodeAt(i);
      if (code < 33 || code > 126) {
        throw new GenomicsFormatError(`Invalid FASTQ quality ASCII code ${code} at read ${totalReads}`);
      }
      const rawQ = code - resolvedOffset;
      if (rawQ < 0 || rawQ >= maxQ) {
        outOfRangeQualities += 1;
      }
      const q = rawQ < 0 ? 0 : rawQ >= maxQ ? maxQ - 1 : rawQ;
      readQualSum += q;
      totalQualitySum += q;
      if (q >= 20) q20Bases += 1;
      if (q >= 30) q30Bases += 1;

      if (i < maxPos) {
        perPosQual[i][q] += 1;
        perPosBase[i][baseIdx] += 1;
      }
    }

    if (len > 0) {
      const meanReadQ = Math.min(maxQ - 1, Math.round(readQualSum / len));
      readMeanQualHist[meanReadQ] += 1;
      const gcPctBin = Math.min(100, Math.round((readGc / len) * 100));
      readGcHist[gcPctBin] += 1;
    }

    for (let a = 0; a < adapters.length; a++) {
      if (upper.includes(adapters[a].sequence)) {
        adapterCounts[a] += 1;
      }
    }

    if (duplicationSampled < opts.duplicateTrackingLimit) {
      duplicationSampled += 1;
      if (len > DUPLICATION_PREFIX_LENGTH) duplicationUsedPrefix = true;
      const key = len > DUPLICATION_PREFIX_LENGTH ? upper.slice(0, DUPLICATION_PREFIX_LENGTH) : upper;
      const prev = seenReads.get(key) ?? 0;
      if (prev > 0) {
        duplicateReads += 1;
        topDuplicates.set(key, prev + 1);
      }
      seenReads.set(key, prev + 1);
    }

    if (onProgress && totalReads % 25000 === 0) {
      onProgress({ readsProcessed: totalReads, basesProcessed: totalBases });
    }
  }

  function flushSampleBuffer() {
    if (bufferedReads === null) return;
    const decision = resolvePhredSample(sampleMinAscii, sampleMaxAscii);
    resolvedOffset = decision.offset;
    phredAmbiguous = decision.ambiguous;
    const pending = bufferedReads;
    bufferedReads = null;
    for (const item of pending) {
      processRead(item.seq, item.qual);
    }
  }

  let lineIndex = 0;
  let header = '';
  let seq = '';
  let plus = '';

  for await (const line of streamLines(source, {
    maxDecompressedBytes: opts.maxDecompressedBytes,
    signal,
    onRawBytes,
  })) {
    const slot = lineIndex % 4;
    lineIndex += 1;

    if (slot === 0) {
      if (!line) {
        lineIndex -= 1;
        continue;
      }
      if (!line.startsWith('@')) {
        throw new GenomicsFormatError(`Invalid FASTQ header at line ${lineIndex}: expected "@"`);
      }
      header = line;
      continue;
    }
    if (slot === 1) {
      seq = line.trim();
      continue;
    }
    if (slot === 2) {
      if (!line.startsWith('+')) {
        throw new GenomicsFormatError(`Invalid FASTQ separator at line ${lineIndex}: expected "+"`);
      }
      plus = line;
      continue;
    }

    const qual = line.trim();
    if (qual.length !== seq.length) {
      throw new GenomicsFormatError(
        `FASTQ sequence/quality length mismatch for ${header.slice(0, 48)} (${seq.length} vs ${qual.length})`,
      );
    }

    const seenCount = totalReads + (bufferedReads ? bufferedReads.length : 0);
    if (seenCount >= opts.maxReads) {
      truncatedByLimit = true;
      break;
    }

    if (bufferedReads !== null) {
      for (let i = 0; i < qual.length; i++) {
        const code = qual.charCodeAt(i);
        if (code < 33 || code > 126) {
          throw new GenomicsFormatError(`Invalid FASTQ quality ASCII code ${code} at line ${lineIndex}`);
        }
        if (code < sampleMinAscii) sampleMinAscii = code;
        if (code > sampleMaxAscii) sampleMaxAscii = code;
      }
      bufferedReads.push({ seq, qual });
      sampleBytes += seq.length + qual.length;
      if (sampleMinAscii < 59 || bufferedReads.length >= sampleLimit || sampleBytes >= sampleByteLimit) {
        flushSampleBuffer();
      }
    } else {
      processRead(seq, qual);
    }
    void plus;
  }

  if (bufferedReads && bufferedReads.length > 0) {
    flushSampleBuffer();
  }

  if (lineIndex % 4 !== 0 && !truncatedByLimit) {
    throw new GenomicsFormatError('Truncated FASTQ record at end of file', 'TRUNCATED_FASTQ');
  }
  if (totalReads === 0) {
    throw new GenomicsFormatError('No FASTQ reads found in input', 'EMPTY_FASTQ');
  }

  const perBaseQuality = [];
  const perBaseComposition = [];
  for (let pos = 0; pos < maxObservedPos; pos++) {
    const qCounts = perPosQual[pos];
    let posTotal = 0;
    let posSum = 0;
    for (let q = 0; q < maxQ; q++) {
      posTotal += qCounts[q];
      posSum += q * qCounts[q];
    }
    if (!posTotal) continue;
    perBaseQuality.push({
      position: pos + 1,
      count: posTotal,
      mean: posSum / posTotal,
      q25: quantileFromHistogram(qCounts, posTotal, 0.25),
      median: quantileFromHistogram(qCounts, posTotal, 0.5),
      q75: quantileFromHistogram(qCounts, posTotal, 0.75),
    });
    const b = perPosBase[pos];
    const bTotal = b[0] + b[1] + b[2] + b[3] + b[4];
    perBaseComposition.push({
      position: pos + 1,
      a: b[0] / bTotal,
      c: b[1] / bTotal,
      g: b[2] / bTotal,
      t: b[3] / bTotal,
      n: b[4] / bTotal,
    });
  }

  const readQualityDistribution = [];
  for (let q = 0; q < maxQ; q++) {
    if (readMeanQualHist[q] > 0) {
      readQualityDistribution.push({ quality: q, count: readMeanQualHist[q] });
    }
  }

  const gcDistribution = [];
  for (let pct = 0; pct <= 100; pct++) {
    gcDistribution.push({ gcPercent: pct, count: readGcHist[pct] });
  }

  const lengthDistribution = [...lengthHist.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([length, count]) => ({ length, count }));

  const adapterSummary = adapters.map((adapter, index) => ({
    name: adapter.name,
    sequence: adapter.sequence,
    count: adapterCounts[index],
    rate: adapterCounts[index] / totalReads,
  }));

  const overrepresented = [...topDuplicates.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([sequence, count]) => ({
      sequence,
      count,
      rate: count / duplicationSampled,
    }));

  const warnings = [];
  if (truncatedByLimit) {
    warnings.push(`Partial analysis: stopped at max reads limit (${opts.maxReads.toLocaleString()} reads).`);
  }
  if (phredAmbiguous) {
    warnings.push('Phred encoding could not be separated unambiguously from the sample; defaulted to Phred+33.');
  }
  if (outOfRangeQualities > 0) {
    warnings.push(`${outOfRangeQualities.toLocaleString()} quality scores fell outside [0, ${maxQ - 1}] for Phred+${resolvedOffset} and were clamped.`);
  }
  if (duplicationUsedPrefix) {
    warnings.push(`Duplication rate for reads >${DUPLICATION_PREFIX_LENGTH} bp is estimated from the first ${DUPLICATION_PREFIX_LENGTH} bp prefix.`);
  }

  const summary = {
    totalReads,
    totalBases,
    minLength,
    maxLength,
    meanLength: totalBases / totalReads,
    n50: computeN50(lengthHist, totalBases),
    phredOffset: resolvedOffset ?? 33,
    phredAmbiguous,
    outOfRangeQualities,
    meanQuality: totalBases ? totalQualitySum / totalBases : 0,
    q20Rate: totalBases ? q20Bases / totalBases : 0,
    q30Rate: totalBases ? q30Bases / totalBases : 0,
    gcRate: totalBases ? (totalG + totalC) / totalBases : 0,
    nBaseRate: totalBases ? totalN / totalBases : 0,
    baseCounts: { a: totalA, c: totalC, g: totalG, t: totalT, n: totalN },
    duplicationSampled,
    duplicateReads,
    duplicationUsedPrefix,
    duplicationPrefixLength: DUPLICATION_PREFIX_LENGTH,
    duplicationRate: duplicationSampled ? duplicateReads / duplicationSampled : 0,
    truncatedByLimit,
    maxReadsLimit: opts.maxReads,
    warnings,
    perBaseQuality,
    perBaseComposition,
    readQualityDistribution,
    gcDistribution,
    lengthDistribution,
    adapters: adapterSummary,
    overrepresented,
  };

  summary.modules = evaluateModuleStatus(summary);
  return summary;
}
