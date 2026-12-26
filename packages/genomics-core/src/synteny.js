import { GenomicsFormatError, streamLines } from './io.js';

function naturalCompare(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

function parseStrictNonNegInt(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return Number.NaN;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : Number.NaN;
}

/**
 * Stream and analyze a minimap2/Li-2018 PAF alignment file (`.paf` or `.paf.gz`)
 * for comparative genomic synteny dotplots and chromosome-to-chromosome ribbons.
 */
export async function analyzePafSynteny(pafSource, {
  minMapq = 0,
  minBlockLen = 100,
  primaryOnly = false,
  maxBlocks = 200_000,
  signal,
} = {}) {
  const blocks = [];
  const targetLengths = new Map();
  const queryLengths = new Map();
  let totalLines = 0;
  let validLines = 0;
  let skippedLines = 0;
  let truncated = false;
  const warnings = [];

  for await (const raw of streamLines(pafSource, { signal })) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    totalLines += 1;
    const cols = line.split('\t');
    if (cols.length < 12) {
      skippedLines += 1;
      continue;
    }
    const qName = cols[0];
    const qLen = parseStrictNonNegInt(cols[1]);
    const qStart = parseStrictNonNegInt(cols[2]);
    const qEnd = parseStrictNonNegInt(cols[3]);
    const strand = cols[4];
    const tName = cols[5];
    const tLen = parseStrictNonNegInt(cols[6]);
    const tStart = parseStrictNonNegInt(cols[7]);
    const tEnd = parseStrictNonNegInt(cols[8]);
    const nMatch = parseStrictNonNegInt(cols[9]);
    const blockLen = parseStrictNonNegInt(cols[10]);
    const mapq = parseStrictNonNegInt(cols[11]);

    if (
      !qName || !tName
      || (strand !== '+' && strand !== '-')
      || !Number.isSafeInteger(qLen) || !Number.isSafeInteger(tLen)
      || !Number.isSafeInteger(qStart) || !Number.isSafeInteger(qEnd)
      || !Number.isSafeInteger(tStart) || !Number.isSafeInteger(tEnd)
      || !Number.isSafeInteger(nMatch) || !Number.isSafeInteger(blockLen) || !Number.isSafeInteger(mapq)
      || qLen <= 0 || tLen <= 0
      || qStart < 0 || qEnd <= qStart || qEnd > qLen
      || tStart < 0 || tEnd <= tStart || tEnd > tLen
      || blockLen <= 0 || nMatch < 0 || nMatch > blockLen
      || mapq < 0 || mapq > 255
    ) {
      skippedLines += 1;
      continue;
    }

    let tp = null;
    let dv = null;
    for (let i = 12; i < cols.length; i++) {
      const tag = cols[i];
      if (tag.startsWith('tp:A:')) tp = tag.slice(5);
      else if (tag.startsWith('dv:f:') || tag.startsWith('de:f:')) {
        const val = Number(tag.slice(5));
        if (Number.isFinite(val)) dv = val;
      }
    }

    validLines += 1;
    targetLengths.set(tName, Math.max(targetLengths.get(tName) || 0, tLen));
    queryLengths.set(qName, Math.max(queryLengths.get(qName) || 0, qLen));

    // PAF reserves 255 for unavailable mapping quality. Preserve the raw
    // sentinel in the export but never count it as evidence of high quality.
    if (mapq < minMapq || (mapq === 255 && minMapq > 0) || blockLen < minBlockLen) continue;
    if (primaryOnly && tp && tp !== 'P' && tp !== 'I') continue;

    if (blocks.length >= maxBlocks) {
      truncated = true;
      warnings.push(`PAF exceeded ${maxBlocks.toLocaleString()} filtered blocks; capped output.`);
      break;
    }

    blocks.push({
      qName,
      qLen,
      qStart,
      qEnd,
      strand,
      tName,
      tLen,
      tStart,
      tEnd,
      nMatch,
      blockLen,
      mapq,
      identity: Math.min(1, nMatch / blockLen),
      tp: tp ?? '',
      dv,
    });
  }

  if (validLines === 0) {
    throw new GenomicsFormatError('No valid 12-column PAF alignment records found.');
  }
  if (skippedLines > 0) {
    warnings.push(`Skipped ${skippedLines.toLocaleString()} malformed PAF line(s).`);
  }

  // Natural-sorted contig lists with cumulative offsets for dotplot & ribbon layout
  const targetNames = [...targetLengths.keys()].sort(naturalCompare);
  const queryNames = [...queryLengths.keys()].sort(naturalCompare);

  let tOffset = 0;
  const targetContigs = targetNames.map((name) => {
    const length = targetLengths.get(name);
    const entry = { name, length, offset: tOffset, alignedBp: 0, blockCount: 0 };
    tOffset += length;
    return entry;
  });
  let qOffset = 0;
  const queryContigs = queryNames.map((name) => {
    const length = queryLengths.get(name);
    const entry = { name, length, offset: qOffset, alignedBp: 0, blockCount: 0 };
    qOffset += length;
    return entry;
  });

  const tMap = new Map(targetContigs.map((c) => [c.name, c]));
  const qMap = new Map(queryContigs.map((c) => [c.name, c]));

  let totalBlockBp = 0;
  let totalMatchBp = 0;
  let forwardBp = 0;
  let invertedBp = 0;
  let sumIdentity = 0;

  for (const b of blocks) {
    totalBlockBp += b.blockLen;
    totalMatchBp += b.nMatch;
    sumIdentity += b.identity;
    if (b.strand === '-') invertedBp += b.blockLen;
    else forwardBp += b.blockLen;
    const tc = tMap.get(b.tName);
    const qc = qMap.get(b.qName);
    if (tc) {
      tc.alignedBp += (b.tEnd - b.tStart);
      tc.blockCount += 1;
    }
    if (qc) {
      qc.alignedBp += (b.qEnd - b.qStart);
      qc.blockCount += 1;
    }
  }

  blocks.sort((a, b) => naturalCompare(a.tName, b.tName) || (a.tStart - b.tStart) || (b.blockLen - a.blockLen));

  return {
    totalLines,
    validLines,
    keptBlocks: blocks.length,
    totalTargetLength: tOffset,
    totalQueryLength: qOffset,
    totalBlockBp,
    weightedIdentity: totalBlockBp > 0 ? (totalMatchBp / totalBlockBp) * 100 : 0,
    meanIdentity: blocks.length > 0 ? (sumIdentity / blocks.length) * 100 : 0,
    forwardBp,
    invertedBp,
    inversionPct: totalBlockBp > 0 ? (invertedBp / totalBlockBp) * 100 : 0,
    targetContigs,
    queryContigs,
    blocks,
    truncated,
    warnings,
  };
}
