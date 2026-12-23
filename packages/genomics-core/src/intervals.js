import { readBoundedText } from './io.js';

const MAX_DEFAULT_INTERVALS = 250_000;
const MAX_DEFAULT_FASTA_BP = 5_000_000;

/**
 * Parse a genomic region string such as `chr1:100-5000` (1-based inclusive display
 * converted to 0-based half-open `[start, end)`) or bare contig `chr1`.
 */
export function parseRegionString(regionText) {
  const raw = String(regionText ?? '').trim();
  if (!raw) return null;
  const cleaned = raw.replace(/,/g, '');
  const match = cleaned.match(/^([^:\s]+)(?::(\d+)-(\d+))?$/);
  if (!match) {
    throw new Error(`Invalid region "${raw}". Use format "chr1:1-5000" or "chr1".`);
  }
  const chrom = match[1];
  if (match[2] === undefined) {
    return { chrom, start: null, end: null };
  }
  const start1 = Number.parseInt(match[2], 10);
  const end1 = Number.parseInt(match[3], 10);
  if (!Number.isFinite(start1) || !Number.isFinite(end1) || start1 < 1 || end1 < start1) {
    throw new Error(`Invalid region coordinates in "${raw}". Start must be >= 1 and end >= start.`);
  }
  return { chrom, start: start1 - 1, end: end1 };
}

function sameChrom(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const na = String(a).toLowerCase().replace(/^chr/, '');
  const nb = String(b).toLowerCase().replace(/^chr/, '');
  return na === nb;
}

/**
 * Resolve an optional genomic region string against observed contig bounds and ordering,
 * returning `{ region, warnings }` matching Genome Tracks semantics.
 */
export function resolveGenomeRegion(chromBounds, chromOrder, regionText, { defaultMaxSpan = Infinity } = {}) {
  const isMap = chromBounds instanceof Map;
  const hasBound = (k) => (isMap ? chromBounds.has(k) : Boolean(chromBounds && Object.hasOwn(chromBounds, k)));
  const getBound = (k) => (isMap ? chromBounds.get(k) : (chromBounds && Object.hasOwn(chromBounds, k) ? chromBounds[k] : undefined));
  const chroms = Array.isArray(chromOrder) && chromOrder.length
    ? chromOrder
    : (isMap ? [...chromBounds.keys()] : Object.keys(chromBounds || {}));
  if (!chroms.length) {
    return { region: null, warnings: [] };
  }

  const warnings = [];
  if (regionText && String(regionText).trim()) {
    const parsedReg = parseRegionString(regionText);
    const matchedChrom = hasBound(parsedReg.chrom)
      ? parsedReg.chrom
      : chroms.find((c) => sameChrom(c, parsedReg.chrom));
    if (!matchedChrom) {
      const fallback = chroms[0];
      const maxEnd = getBound(fallback) || 5000;
      warnings.push(`Contig "${parsedReg.chrom}" was not found; showing full "${fallback}" (1-${maxEnd.toLocaleString()}).`);
      return { region: { chrom: fallback, start: 0, end: maxEnd }, warnings };
    }
    const maxEnd = getBound(matchedChrom) || 5000;
    const start = parsedReg.start !== null ? parsedReg.start : 0;
    const end = parsedReg.end !== null ? parsedReg.end : maxEnd;
    if (start >= maxEnd) {
      warnings.push(`Requested region ${matchedChrom}:${(start + 1).toLocaleString()}-${end.toLocaleString()} lies beyond observed contig end (${maxEnd.toLocaleString()} bp).`);
    }
    return { region: { chrom: matchedChrom, start, end }, warnings };
  }

  const chrom = chroms[0];
  const maxEnd = getBound(chrom) || 5000;
  const end = Math.min(maxEnd, defaultMaxSpan);
  return { region: { chrom, start: 0, end }, warnings };
}

/** Detect genomic track format from filename and optional leading text lines. */
export function detectTrackFormat(name = '', sampleText = '') {
  const lower = String(name).toLowerCase().replace(/\.gz$/, '');
  if (lower.endsWith('.bedgraph') || lower.endsWith('.bg')) return 'bedgraph';
  if (lower.endsWith('.bed') || lower.endsWith('.narrowpeak') || lower.endsWith('.broadpeak')) return 'bed';
  if (lower.endsWith('.gff3') || lower.endsWith('.gff') || lower.endsWith('.gtf')) return 'gff';
  if (lower.endsWith('.fa') || lower.endsWith('.fasta') || lower.endsWith('.fna')) return 'fasta';

  const lines = String(sampleText).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines.slice(0, 20)) {
    if (line.startsWith('>')) return 'fasta';
    if (line.startsWith('##gff-version')) return 'gff';
    if (/^track\b[^\n]*type=bedGraph/i.test(line)) return 'bedgraph';
    if (line.startsWith('#') || line.startsWith('track ') || line.startsWith('browser ')) continue;
    const cols = line.split('\t');
    if (cols.length >= 9 && /^\d+$/.test(cols[3]) && /^\d+$/.test(cols[4])) return 'gff';
    if (cols.length === 4 && /^\d+$/.test(cols[1]) && /^\d+$/.test(cols[2]) && Number.isFinite(Number(cols[3]))) {
      return 'bedgraph';
    }
    if (cols.length >= 3 && /^\d+$/.test(cols[1]) && /^\d+$/.test(cols[2])) return 'bed';
    break;
  }
  return 'bed';
}

function normalizeStrand(raw) {
  return raw === '+' || raw === '-' ? raw : '.';
}

function decodeGffValue(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseGffAttributes(attrText = '') {
  const attrs = {};
  const rawParents = [];
  const parts = String(attrText).split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      const key = trimmed.slice(0, eqIdx).trim();
      const rawVal = trimmed.slice(eqIdx + 1).trim();
      attrs[key] = decodeGffValue(rawVal);
      if (key === 'Parent') {
        for (const item of rawVal.split(',')) {
          const decoded = decodeGffValue(item.trim());
          if (decoded) rawParents.push(decoded);
        }
      }
    } else {
      const m = trimmed.match(/^([^\s]+)\s+"?([^"]*)"?$/);
      if (m) attrs[m[1]] = m[2];
    }
  }
  const parents = rawParents.length > 0
    ? rawParents
    : (attrs.transcript_id ? [attrs.transcript_id] : (attrs.gene_id ? [attrs.gene_id] : []));
  return { attrs, parents };
}

/**
 * Parse BED3–BED12 text into validated 0-based half-open intervals.
 */
export function parseBed(text, { maxIntervals = MAX_DEFAULT_INTERVALS, name = 'track.bed' } = {}) {
  const lines = String(text ?? '').split(/\r?\n/);
  const intervals = [];
  const warnings = [];
  const chromBounds = new Map();
  let skipped = 0;
  let truncated = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith('#') || raw.startsWith('track ') || raw.startsWith('track\t') || raw.startsWith('browser ')) {
      continue;
    }
    const cols = raw.includes('\t') ? raw.split('\t') : raw.split(/\s+/);
    if (cols.length < 3) {
      skipped += 1;
      continue;
    }
    const chrom = cols[0].trim();
    const start = Number.parseInt(cols[1], 10);
    const end = Number.parseInt(cols[2], 10);
    if (!chrom || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
      skipped += 1;
      continue;
    }
    if (intervals.length >= maxIntervals) {
      truncated = true;
      break;
    }
    const scoreRaw = cols[4] !== undefined && cols[4] !== '.' ? Number(cols[4]) : null;
    const interval = {
      chrom,
      start,
      end,
      name: cols[3] && cols[3] !== '.' ? cols[3] : `${chrom}:${start + 1}-${end}`,
      score: Number.isFinite(scoreRaw) ? scoreRaw : null,
      strand: normalizeStrand(cols[5]),
    };
    if (cols.length >= 12) {
      const blockCount = Number.parseInt(cols[9], 10);
      const sizes = cols[10].split(',').filter(Boolean).map((n) => Number.parseInt(n, 10));
      const starts = cols[11].split(',').filter(Boolean).map((n) => Number.parseInt(n, 10));
      if (Number.isInteger(blockCount) && blockCount > 0 && sizes.length >= blockCount && starts.length >= blockCount) {
        const blocks = [];
        for (let b = 0; b < blockCount; b++) {
          if (Number.isInteger(sizes[b]) && sizes[b] > 0 && Number.isInteger(starts[b]) && starts[b] >= 0) {
            blocks.push({ start: start + starts[b], end: Math.min(end, start + starts[b] + sizes[b]) });
          }
        }
        if (blocks.length) interval.blocks = blocks;
      }
    }
    intervals.push(interval);
    const prev = chromBounds.get(chrom);
    if (!prev || end > prev) chromBounds.set(chrom, end);
  }

  if (skipped > 0) warnings.push(`${name}: skipped ${skipped} malformed BED line(s).`);
  if (truncated) warnings.push(`${name}: capped at ${maxIntervals.toLocaleString()} intervals.`);

  return {
    format: 'bed',
    name,
    intervals,
    chroms: [...chromBounds.keys()],
    chromBounds: Object.fromEntries(chromBounds),
    skipped,
    truncated,
    warnings,
  };
}

/**
 * Parse bedGraph (`chrom start end value`) into validated 0-based half-open signal bins.
 */
export function parseBedGraph(text, { maxIntervals = MAX_DEFAULT_INTERVALS, name = 'signal.bedgraph' } = {}) {
  const lines = String(text ?? '').split(/\r?\n/);
  const bins = [];
  const warnings = [];
  const chromBounds = new Map();
  let skipped = 0;
  let truncated = false;
  let minVal = Infinity;
  let maxVal = -Infinity;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith('#') || raw.startsWith('track ') || raw.startsWith('track\t') || raw.startsWith('browser ')) {
      continue;
    }
    const cols = raw.split(/\s+/);
    if (cols.length < 4) {
      skipped += 1;
      continue;
    }
    const chrom = cols[0];
    const start = Number.parseInt(cols[1], 10);
    const end = Number.parseInt(cols[2], 10);
    const value = Number(cols[3]);
    if (!chrom || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || !Number.isFinite(value)) {
      skipped += 1;
      continue;
    }
    if (bins.length >= maxIntervals) {
      truncated = true;
      break;
    }
    bins.push({ chrom, start, end, value });
    if (value < minVal) minVal = value;
    if (value > maxVal) maxVal = value;
    const prev = chromBounds.get(chrom);
    if (!prev || end > prev) chromBounds.set(chrom, end);
  }

  if (skipped > 0) warnings.push(`${name}: skipped ${skipped} malformed bedGraph line(s).`);
  if (truncated) warnings.push(`${name}: capped at ${maxIntervals.toLocaleString()} bins.`);

  return {
    format: 'bedgraph',
    name,
    bins,
    minValue: Number.isFinite(minVal) ? minVal : 0,
    maxValue: Number.isFinite(maxVal) ? maxVal : 0,
    chroms: [...chromBounds.keys()],
    chromBounds: Object.fromEntries(chromBounds),
    skipped,
    truncated,
    warnings,
  };
}

/**
 * Parse GFF3/GTF annotations (1-based closed `[start, end]`) into 0-based half-open intervals.
 */
export function parseGff3(text, { maxIntervals = MAX_DEFAULT_INTERVALS, name = 'annotations.gff3' } = {}) {
  const lines = String(text ?? '').split(/\r?\n/);
  const features = [];
  const warnings = [];
  const chromBounds = new Map();
  let skipped = 0;
  let truncated = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw) continue;
    if (raw === '##FASTA') break;
    if (raw.startsWith('#')) continue;
    const cols = raw.split('\t');
    if (cols.length < 9) {
      skipped += 1;
      continue;
    }
    const chrom = cols[0];
    const source = cols[1];
    const type = cols[2];
    const start1 = Number.parseInt(cols[3], 10);
    const end1 = Number.parseInt(cols[4], 10);
    if (!chrom || !Number.isInteger(start1) || !Number.isInteger(end1) || start1 < 1 || end1 < start1) {
      skipped += 1;
      continue;
    }
    if (features.length >= maxIntervals) {
      truncated = true;
      break;
    }
    const { attrs, parents } = parseGffAttributes(cols[8]);
    const scoreRaw = cols[5] !== '.' ? Number(cols[5]) : null;
    const start = start1 - 1;
    const end = end1;
    const label = attrs.Name || attrs.gene_name || attrs.ID || attrs.gene_id || attrs.transcript_id || type;
    features.push({
      chrom,
      source,
      type,
      start,
      end,
      score: Number.isFinite(scoreRaw) ? scoreRaw : null,
      strand: normalizeStrand(cols[6]),
      phase: cols[7] === '.' ? null : cols[7],
      id: attrs.ID || attrs.transcript_id || attrs.gene_id || null,
      parent: attrs.Parent || attrs.transcript_id || attrs.gene_id || null,
      parents,
      name: label,
      attributes: attrs,
    });
    const prev = chromBounds.get(chrom);
    if (!prev || end > prev) chromBounds.set(chrom, end);
  }

  if (skipped > 0) warnings.push(`${name}: skipped ${skipped} malformed GFF/GTF line(s).`);
  if (truncated) warnings.push(`${name}: capped at ${maxIntervals.toLocaleString()} features.`);

  return {
    format: 'gff',
    name,
    features,
    intervals: features,
    chroms: [...chromBounds.keys()],
    chromBounds: Object.fromEntries(chromBounds),
    skipped,
    truncated,
    warnings,
  };
}

/**
 * Parse a FASTA file into contig sequence records (capped to protect browser memory).
 */
export function parseFastaTracks(text, { maxBp = MAX_DEFAULT_FASTA_BP, name = 'reference.fa' } = {}) {
  const lines = String(text ?? '').split(/\r?\n/);
  const records = [];
  const warnings = [];
  let current = null;
  let totalBp = 0;
  let truncated = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('>')) {
      if (current) records.push({ ...current, sequence: current.chunks.join('') });
      const header = line.slice(1).trim();
      const chrom = header.split(/\s+/)[0] || `contig_${records.length + 1}`;
      current = { chrom, description: header, chunks: [], length: 0 };
      continue;
    }
    if (!current) continue;
    const clean = line.replace(/\s+/g, '').toUpperCase();
    if (totalBp + clean.length > maxBp) {
      const remain = Math.max(0, maxBp - totalBp);
      if (remain > 0) {
        current.chunks.push(clean.slice(0, remain));
        current.length += remain;
        totalBp += remain;
      }
      truncated = true;
      break;
    }
    current.chunks.push(clean);
    current.length += clean.length;
    totalBp += clean.length;
  }
  if (current) records.push({ ...current, sequence: current.chunks.join('') });
  if (truncated) warnings.push(`${name}: truncated sequence display at ${maxBp.toLocaleString()} bp.`);

  const chromBounds = {};
  for (const rec of records) chromBounds[rec.chrom] = rec.length;

  return {
    format: 'fasta',
    name,
    records: records.map(({ chrom, description, length, sequence }) => ({ chrom, description, length, sequence })),
    chroms: records.map((r) => r.chrom),
    chromBounds,
    totalBp,
    truncated,
    warnings,
  };
}

const UTF8_ENCODER = new TextEncoder();

/** Parse any supported text genomic track (BED, bedGraph, GFF3/GTF, FASTA), plain or gzipped. */
export async function parseTrackFile(file, options = {}) {
  const text = await readBoundedText(file, {
    maxDecompressedBytes: options.maxDecompressedBytes,
    signal: options.signal,
  });
  const format = options.format || detectTrackFormat(file?.name || options.name || '', text);
  const name = file?.name || options.name || `track.${format}`;
  const parsed = format === 'bedgraph'
    ? parseBedGraph(text, { ...options, name })
    : format === 'gff'
      ? parseGff3(text, { ...options, name })
      : format === 'fasta'
        ? parseFastaTracks(text, { ...options, name })
        : parseBed(text, { ...options, name });
  return { ...parsed, decompressedBytes: UTF8_ENCODER.encode(text).byteLength };
}

/** Parse BED or GFF3/GTF into normalized interval records for interval algebra. */
export async function parseIntervalFile(file, options = {}) {
  const text = typeof file === 'string' ? file : await readBoundedText(file, { signal: options.signal });
  const name = typeof file === 'string' ? (options.name || 'intervals.bed') : (file?.name || options.name || 'intervals.bed');
  const format = detectTrackFormat(name, text);
  if (format === 'gff') {
    const parsed = parseGff3(text, { ...options, name });
    return {
      format: 'gff',
      name,
      intervals: parsed.features.map((f) => ({
        chrom: f.chrom,
        start: f.start,
        end: f.end,
        name: f.name,
        score: f.score,
        strand: f.strand,
        type: f.type,
      })),
      chromBounds: parsed.chromBounds,
      skipped: parsed.skipped,
      truncated: parsed.truncated,
      warnings: parsed.warnings,
    };
  }
  return parseBed(text, { ...options, name });
}

function groupByKey(intervals, strandSpecific) {
  const groups = new Map();
  for (const iv of intervals) {
    if (!iv || iv.end <= iv.start) continue;
    const key = strandSpecific ? `${iv.chrom}\0${iv.strand || '.'}` : iv.chrom;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(iv);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => a.start - b.start || a.end - b.end);
  }
  return groups;
}

function compareChroms(a, b) {
  const numA = a.replace(/^chr/i, '');
  const numB = b.replace(/^chr/i, '');
  const intA = /^\d+$/.test(numA) ? Number(numA) : NaN;
  const intB = /^\d+$/.test(numB) ? Number(numB) : NaN;
  if (Number.isFinite(intA) && Number.isFinite(intB)) return intA - intB;
  if (Number.isFinite(intA)) return -1;
  if (Number.isFinite(intB)) return 1;
  return a.localeCompare(b);
}

/**
 * Merge overlapping or book-ended intervals (within `mergeDistance` bp), matching `bedtools merge`.
 */
export function mergeIntervals(intervals, { mergeDistance = 0, strandSpecific = false } = {}) {
  const dist = Math.max(0, Number.isFinite(mergeDistance) ? Math.floor(mergeDistance) : 0);
  const groups = groupByKey(intervals, strandSpecific);
  const merged = [];

  for (const list of groups.values()) {
    let cur = null;
    for (const iv of list) {
      if (!cur) {
        cur = {
          chrom: iv.chrom,
          start: iv.start,
          end: iv.end,
          strand: strandSpecific ? (iv.strand || '.') : '.',
          count: 1,
          name: iv.name || `${iv.chrom}:${iv.start + 1}-${iv.end}`,
        };
      } else if (iv.start <= cur.end + dist) {
        if (iv.end > cur.end) cur.end = iv.end;
        cur.count += 1;
      } else {
        merged.push(cur);
        cur = {
          chrom: iv.chrom,
          start: iv.start,
          end: iv.end,
          strand: strandSpecific ? (iv.strand || '.') : '.',
          count: 1,
          name: iv.name || `${iv.chrom}:${iv.start + 1}-${iv.end}`,
        };
      }
    }
    if (cur) merged.push(cur);
  }

  merged.sort((a, b) => compareChroms(a.chrom, b.chrom) || a.start - b.start || a.end - b.end);
  return merged;
}

/**
 * Sweep-line interval intersection (`bedtools intersect` default piece output).
 * Enforces `maxOutput` so combinatorial overlaps on dense tracks cannot exhaust browser memory.
 */
export function intersectIntervals(trackA, trackB, {
  strandSpecific = false,
  minOverlapBp = 1,
  maxOutput = MAX_DEFAULT_INTERVALS,
  onTruncate = null,
} = {}) {
  const minBp = Math.max(1, Number.isFinite(minOverlapBp) ? Math.floor(minOverlapBp) : 1);
  const cap = Math.max(1, Number.isFinite(maxOutput) ? Math.floor(maxOutput) : MAX_DEFAULT_INTERVALS);
  const groupsA = groupByKey(trackA, strandSpecific);
  const groupsB = groupByKey(trackB, strandSpecific);
  const out = [];
  let truncated = false;

  outer: for (const [key, listA] of groupsA.entries()) {
    const listB = groupsB.get(key);
    if (!listB || !listB.length) continue;
    let jStart = 0;
    for (const a of listA) {
      while (jStart < listB.length && listB[jStart].end <= a.start) jStart += 1;
      for (let j = jStart; j < listB.length && listB[j].start < a.end; j++) {
        const b = listB[j];
        const s = Math.max(a.start, b.start);
        const e = Math.min(a.end, b.end);
        if (e - s >= minBp) {
          if (out.length >= cap) {
            truncated = true;
            break outer;
          }
          out.push({
            chrom: a.chrom,
            start: s,
            end: e,
            name: a.name || `${a.chrom}:${s + 1}-${e}`,
            strand: a.strand || '.',
            overlapBp: e - s,
          });
        }
      }
    }
  }
  if (truncated) onTruncate?.(cap);

  out.sort((a, b) => compareChroms(a.chrom, b.chrom) || a.start - b.start || a.end - b.end);
  return out;
}

/**
 * Subtract all intervals of Track B from Track A (`bedtools subtract` exact piece removal).
 */
export function subtractIntervals(trackA, trackB, { strandSpecific = false } = {}) {
  const groupsA = groupByKey(trackA, strandSpecific);
  const mergedB = mergeIntervals(trackB, { mergeDistance: 0, strandSpecific });
  const groupsB = groupByKey(mergedB, strandSpecific);
  const out = [];

  for (const [key, listA] of groupsA.entries()) {
    const listB = groupsB.get(key) || [];
    let jStart = 0;
    for (const a of listA) {
      while (jStart < listB.length && listB[jStart].end <= a.start) jStart += 1;
      let cursor = a.start;
      for (let j = jStart; j < listB.length && listB[j].start < a.end; j++) {
        const b = listB[j];
        if (b.start > cursor) {
          out.push({
            chrom: a.chrom,
            start: cursor,
            end: Math.min(b.start, a.end),
            name: a.name || `${a.chrom}:${cursor + 1}-${Math.min(b.start, a.end)}`,
            strand: a.strand || '.',
          });
        }
        if (b.end > cursor) cursor = b.end;
        if (cursor >= a.end) break;
      }
      if (cursor < a.end) {
        out.push({
          chrom: a.chrom,
          start: cursor,
          end: a.end,
          name: a.name || `${a.chrom}:${cursor + 1}-${a.end}`,
          strand: a.strand || '.',
        });
      }
    }
  }

  out.sort((a, b) => compareChroms(a.chrom, b.chrom) || a.start - b.start || a.end - b.end);
  return out;
}

/**
 * Compute genomic complement (uncovered gaps from 0 to chromBound on each contig).
 */
export function complementIntervals(trackA, { chromBounds = null } = {}) {
  const merged = mergeIntervals(trackA, { mergeDistance: 0, strandSpecific: false });
  const byChrom = groupByKey(merged, false);
  const out = [];

  const allChroms = new Set(byChrom.keys());
  if (chromBounds) {
    for (const c of Object.keys(chromBounds)) allChroms.add(c);
  }
  const sortedChroms = [...allChroms].sort(compareChroms);

  for (const chrom of sortedChroms) {
    const list = byChrom.get(chrom) || [];
    const maxEnd = chromBounds && Object.hasOwn(chromBounds, chrom)
      ? Math.max(0, chromBounds[chrom])
      : (list.length ? list[list.length - 1].end : 0);
    if (maxEnd <= 0) continue;
    let cursor = 0;
    for (const iv of list) {
      const s = Math.max(0, Math.min(iv.start, maxEnd));
      const e = Math.max(0, Math.min(iv.end, maxEnd));
      if (e <= s) continue;
      if (s > cursor) {
        out.push({ chrom, start: cursor, end: s, name: `gap_${chrom}_${cursor + 1}_${s}`, strand: '.' });
      }
      if (e > cursor) cursor = e;
      if (cursor >= maxEnd) break;
    }
    if (maxEnd > cursor) {
      out.push({ chrom, start: cursor, end: maxEnd, name: `gap_${chrom}_${cursor + 1}_${maxEnd}`, strand: '.' });
    }
  }
  return out;
}

function sumBp(intervals) {
  let total = 0;
  for (const iv of intervals) total += Math.max(0, iv.end - iv.start);
  return total;
}

/**
 * Compute exact `bedtools jaccard` statistics on merged Track A and Track B.
 * Aggregate statistics (`intersectionBp`, `unionBp`, `jaccard`, `nIntersections`) are always exact
 * regardless of any `maxOutput` cap applied to the materialized `intersections` list.
 */
export function computeJaccard(trackA, trackB, {
  strandSpecific = false,
  maxOutput = Infinity,
  onTruncate = null,
} = {}) {
  const mergedA = mergeIntervals(trackA, { mergeDistance: 0, strandSpecific });
  const mergedB = mergeIntervals(trackB, { mergeDistance: 0, strandSpecific });
  const groupsA = groupByKey(mergedA, strandSpecific);
  const groupsB = groupByKey(mergedB, strandSpecific);
  const intersections = [];
  let intersectionBp = 0;
  let nIntersections = 0;
  let truncated = false;

  for (const [key, listA] of groupsA.entries()) {
    const listB = groupsB.get(key);
    if (!listB || !listB.length) continue;
    let i = 0;
    let j = 0;
    while (i < listA.length && j < listB.length) {
      const a = listA[i];
      const b = listB[j];
      const start = Math.max(a.start, b.start);
      const end = Math.min(a.end, b.end);
      if (end > start) {
        intersectionBp += (end - start);
        nIntersections += 1;
        if (intersections.length < maxOutput) {
          intersections.push({
            chrom: a.chrom,
            start,
            end,
            name: `${a.name || 'A'}|${b.name || 'B'}`,
            strand: strandSpecific ? a.strand : '.',
          });
        } else if (!truncated) {
          truncated = true;
          if (typeof onTruncate === 'function') onTruncate(maxOutput);
        }
      }
      if (a.end <= b.end) i += 1;
      else j += 1;
    }
  }

  intersections.sort((a, b) => compareChroms(a.chrom, b.chrom) || a.start - b.start || a.end - b.end);
  const bpA = sumBp(mergedA);
  const bpB = sumBp(mergedB);
  const unionBp = bpA + bpB - intersectionBp;
  const jaccard = unionBp > 0 ? intersectionBp / unionBp : 0;
  return {
    intersectionBp,
    unionBp,
    jaccard,
    nIntersections,
    mergedABp: bpA,
    mergedBBp: bpB,
    intersections,
    truncated,
  };
}

/**
 * Parse a strict 2-column `.genome`/`.sizes` or 5-column `.fai` chromosome sizes file into `{ chrom: size }`.
 * Returns `{}` if the file is empty, has duplicate contigs, or contains non-conforming rows.
 */
export function parseGenomeBounds(text, { allowFai = true } = {}) {
  const bounds = Object.create(null);
  const lines = String(text ?? '').split(/\r?\n/);
  let count = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const cols = line.split(/\t/);
    if (cols.length === 2) {
      const chrom = cols[0].trim();
      const lenStr = cols[1].trim();
      if (!chrom || !/^\d+$/.test(lenStr) || Object.hasOwn(bounds, chrom)) return {};
      const len = Number.parseInt(lenStr, 10);
      if (!Number.isSafeInteger(len) || len <= 0) return {};
      bounds[chrom] = len;
      count += 1;
    } else if (allowFai && cols.length === 5) {
      const chrom = cols[0].trim();
      if (!chrom || Object.hasOwn(bounds, chrom) || !cols.slice(1).every((c) => /^\d+$/.test(c.trim()))) return {};
      const len = Number.parseInt(cols[1], 10);
      const offset = Number.parseInt(cols[2], 10);
      const lineBases = Number.parseInt(cols[3], 10);
      const lineBytes = Number.parseInt(cols[4], 10);
      if (len <= 0 || offset < 0 || lineBases <= 0 || lineBytes < lineBases) return {};
      bounds[chrom] = len;
      count += 1;
    } else {
      return {};
    }
  }
  return count > 0 ? { ...bounds } : {};
}

/**
 * Summarize Track A, optional Track B, and result intervals per chromosome in O(N) grouping,
 * honoring `strandSpecific` so per-chromosome Jaccard and coverage agree with global results.
 */
export function summarizeIntervalsByChrom(trackA, trackB, resultIntervals, { strandSpecific = false } = {}) {
  const byA = new Map();
  const byB = new Map();
  const byR = new Map();
  const chroms = new Set();

  const bucket = (list, target) => {
    for (const iv of list || []) {
      chroms.add(iv.chrom);
      let arr = target.get(iv.chrom);
      if (!arr) {
        arr = [];
        target.set(iv.chrom, arr);
      }
      arr.push(iv);
    }
  };
  bucket(trackA, byA);
  bucket(trackB, byB);
  bucket(resultIntervals, byR);

  const sorted = [...chroms].sort(compareChroms);
  const hasB = Boolean(trackB && trackB.length);
  return sorted.map((chrom) => {
    const a = byA.get(chrom) || [];
    const b = byB.get(chrom) || [];
    const r = byR.get(chrom) || [];
    const jac = hasB ? computeJaccard(a, b, { strandSpecific }) : null;
    return {
      chrom,
      countA: a.length,
      bpA: sumBp(mergeIntervals(a, { strandSpecific })),
      countB: b.length,
      bpB: sumBp(mergeIntervals(b, { strandSpecific })),
      countResult: r.length,
      bpResult: sumBp(mergeIntervals(r, { strandSpecific })),
      jaccard: jac ? jac.jaccard : null,
    };
  });
}

/** Serialize intervals to clean BED6 text. When `includeEmptyHeader` is true, empty sets emit a valid comment header. */
export function serializeBed(intervals, { includeEmptyHeader = false } = {}) {
  const lines = intervals.map((iv) => {
    const name = iv.name || `${iv.chrom}:${iv.start + 1}-${iv.end}`;
    const score = iv.score !== null && iv.score !== undefined ? iv.score : (iv.count ?? 0);
    const strand = iv.strand || '.';
    return `${iv.chrom}\t${iv.start}\t${iv.end}\t${name}\t${score}\t${strand}`;
  });
  if (!lines.length) {
    return includeEmptyHeader ? '# chrom\tstart\tend\tname\tscore\tstrand\n' : '';
  }
  return `${lines.join('\n')}\n`;
}

/** Greedy non-overlapping row packer for displaying BED/GFF features cleanly in genome tracks. */
export function packIntervalRows(intervals, { minGapBp = 0, maxRows = 14 } = {}) {
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  const rowEnds = [];
  const placed = [];
  let overflow = 0;

  for (const iv of sorted) {
    let assigned = -1;
    for (let r = 0; r < rowEnds.length; r++) {
      if (iv.start >= rowEnds[r] + minGapBp) {
        assigned = r;
        rowEnds[r] = iv.end;
        break;
      }
    }
    if (assigned === -1) {
      if (rowEnds.length >= maxRows) {
        overflow += 1;
        continue;
      }
      assigned = rowEnds.length;
      rowEnds.push(iv.end);
    }
    placed.push({ ...iv, row: assigned });
  }
  return { rows: rowEnds.length, placed, overflow };
}
