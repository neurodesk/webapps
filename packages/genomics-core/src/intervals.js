import {
  DEFAULT_MAX_DECOMPRESSED_BYTES,
  DEFAULT_MAX_LINE_BYTES,
  GenomicsLimitError,
  makeBudgetExceededError,
  streamDecodedChunks,
} from './io.js';

const MAX_DEFAULT_INTERVALS = 250_000;
const MAX_DEFAULT_FASTA_BP = 5_000_000;
const PLAIN_INT_RE = /^\d+$/;
const ZERO_FRAC_INT_RE = /^\d+\.0+$/;
const SCI_INT_RE = /^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/;

function isExactScientificInteger(trimmed) {
  const match = SCI_INT_RE.exec(trimmed);
  if (!match) return false;
  const intPart = match[1];
  const fracPart = match[2] || '';
  const exp = Number.parseInt(match[3], 10);
  if (!Number.isSafeInteger(exp)) return false;
  const digits = intPart + fracPart;
  let lastNz = digits.length - 1;
  while (lastNz >= 0 && digits.charCodeAt(lastNz) === 48) lastNz -= 1;
  if (lastNz === -1) return true;
  return lastNz <= intPart.length - 1 + exp;
}

function parseGenomicCoord(raw) {
  if (typeof raw !== 'string') return { value: Number.NaN, scientific: false };
  const trimmed = raw.trim();
  if (PLAIN_INT_RE.test(trimmed) || ZERO_FRAC_INT_RE.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isSafeInteger(n) ? { value: n, scientific: false } : { value: Number.NaN, scientific: false };
  }
  if (isExactScientificInteger(trimmed)) {
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= 0 ? { value: n, scientific: true } : { value: Number.NaN, scientific: false };
  }
  return { value: Number.NaN, scientific: false };
}

function isGenomicCoordString(raw) {
  return Number.isSafeInteger(parseGenomicCoord(raw).value);
}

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

function normalizeChromAlias(c) {
  const s = String(c ?? '').toLowerCase().replace(/^chr/, '');
  return s === 'mt' ? 'm' : s;
}

function sameChrom(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return normalizeChromAlias(a) === normalizeChromAlias(b);
}

/**
 * Harmonize Track B chromosome names against Track A when the tracks differ only
 * by "chr"-prefix style (e.g. Ensembl "22" vs UCSC "chr22", or "MT" vs "chrM").
 * Keeps Track A's chromosome names in output and returns clear notices when
 * prefixes were matched or when the tracks share no chromosomes at all.
 */
export function harmonizeTrackChroms(trackA, trackB) {
  const chromsA = new Set();
  for (const iv of trackA || []) {
    if (iv?.chrom) chromsA.add(iv.chrom);
  }
  const chromsB = new Set();
  for (const iv of trackB || []) {
    if (iv?.chrom) chromsB.add(iv.chrom);
  }
  if (!chromsA.size || !chromsB.size) {
    return { trackB: trackB || [], remapped: [], sharedCount: 0, warnings: [] };
  }

  const aByAlias = new Map();
  for (const c of chromsA) {
    const alias = normalizeChromAlias(c);
    let list = aByAlias.get(alias);
    if (!list) {
      list = [];
      aByAlias.set(alias, list);
    }
    list.push(c);
  }

  const bByAlias = new Map();
  for (const c of chromsB) {
    const alias = normalizeChromAlias(c);
    let list = bByAlias.get(alias);
    if (!list) {
      list = [];
      bByAlias.set(alias, list);
    }
    list.push(c);
  }

  const renameMap = new Map();
  const remapped = [];
  const ambiguous = new Map();
  let sharedCount = 0;

  for (const b of chromsB) {
    if (chromsA.has(b)) {
      sharedCount += 1;
      continue;
    }
    const alias = normalizeChromAlias(b);
    const aList = aByAlias.get(alias);
    const bList = bByAlias.get(alias);
    if (aList && aList.length === 1 && bList && bList.length === 1) {
      const targetA = aList[0];
      renameMap.set(b, targetA);
      remapped.push([targetA, b]);
      sharedCount += 1;
    } else if (aList && aList.length > 0 && !ambiguous.has(alias)) {
      ambiguous.set(alias, [aList, bList || [b]]);
    }
  }

  const warnings = [];
  if (remapped.length > 0) {
    const sample = remapped.slice(0, 3).map(([a, b]) => `"${a}" vs "${b}"`).join(', ');
    const more = remapped.length > 3 ? ` (+${remapped.length - 3} more)` : '';
    warnings.push(`Matched chromosome names across "chr"-prefix styles (${sample}${more}); output keeps Track A names.`);
  }
  if (ambiguous.size > 0) {
    const sample = [...ambiguous.values()]
      .slice(0, 3)
      .map(([aList, bList]) => `${aList.join('/')} vs ${bList.join('/')}`)
      .join(', ');
    warnings.push(`Skipped ambiguous chromosome alias mapping (${sample}); kept original names.`);
  }
  if (sharedCount === 0) {
    const sampleA = [...chromsA].slice(0, 3).join(', ');
    const sampleB = [...chromsB].slice(0, 3).join(', ');
    warnings.push(`Track A and Track B share no chromosome names (Track A: ${sampleA}; Track B: ${sampleB}).`);
  }

  const harmonizedB = renameMap.size > 0
    ? trackB.map((iv) => (iv && renameMap.has(iv.chrom) ? { ...iv, chrom: renameMap.get(iv.chrom) } : iv))
    : trackB;

  return { trackB: harmonizedB, remapped, sharedCount, warnings };
}

/**
 * Harmonize genome bounds keys (`{ chrom: size }`) against Track A chromosome names
 * across "chr"-prefix styles (e.g. Track A "22" with sizes file "chr22").
 */
export function harmonizeChromBounds(trackA, chromBounds) {
  if (!chromBounds || typeof chromBounds !== 'object') {
    return { chromBounds, remapped: [], sharedCount: 0, warnings: [] };
  }
  const boundKeys = Object.keys(chromBounds);
  const chromsA = new Set();
  for (const iv of trackA || []) {
    if (iv?.chrom) chromsA.add(iv.chrom);
  }
  if (!chromsA.size || !boundKeys.length) {
    return { chromBounds, remapped: [], sharedCount: 0, warnings: [] };
  }

  const aByAlias = new Map();
  for (const c of chromsA) {
    const alias = normalizeChromAlias(c);
    let list = aByAlias.get(alias);
    if (!list) {
      list = [];
      aByAlias.set(alias, list);
    }
    list.push(c);
  }
  const bByAlias = new Map();
  for (const b of boundKeys) {
    const alias = normalizeChromAlias(b);
    let list = bByAlias.get(alias);
    if (!list) {
      list = [];
      bByAlias.set(alias, list);
    }
    list.push(b);
  }

  const outBounds = Object.create(null);
  const remapped = [];
  const ambiguous = new Map();
  let sharedCount = 0;

  for (const b of boundKeys) {
    const size = chromBounds[b];
    if (chromsA.has(b)) {
      outBounds[b] = size;
      sharedCount += 1;
      continue;
    }
    const alias = normalizeChromAlias(b);
    const aList = aByAlias.get(alias);
    const bList = bByAlias.get(alias);
    if (aList && aList.length === 1 && bList && bList.length === 1) {
      outBounds[aList[0]] = size;
      remapped.push([aList[0], b]);
      sharedCount += 1;
    } else {
      outBounds[b] = size;
      if (aList && aList.length > 0 && !ambiguous.has(alias)) {
        ambiguous.set(alias, [aList, bList || [b]]);
      }
    }
  }

  const warnings = [];
  if (remapped.length > 0) {
    const sample = remapped.slice(0, 3).map(([a, b]) => `"${a}" vs "${b}"`).join(', ');
    const more = remapped.length > 3 ? ` (+${remapped.length - 3} more)` : '';
    warnings.push(`Matched chromosome names against genome bounds across "chr"-prefix styles (${sample}${more}); output keeps Track A names.`);
  }
  if (ambiguous.size > 0) {
    const sample = [...ambiguous.values()]
      .slice(0, 3)
      .map(([aList, bList]) => `${aList.join('/')} vs ${bList.join('/')}`)
      .join(', ');
    warnings.push(`Skipped ambiguous chromosome alias mapping against genome bounds (${sample}); kept original names.`);
  }
  if (sharedCount === 0) {
    const sampleA = [...chromsA].slice(0, 3).join(', ');
    const sampleB = boundKeys.slice(0, 3).join(', ');
    warnings.push(`Track A and genome sizes file share no chromosome names (Track A: ${sampleA}; genome: ${sampleB}).`);
  }

  return {
    chromBounds: remapped.length > 0 ? { ...outBounds } : chromBounds,
    remapped,
    sharedCount,
    warnings,
  };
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

function detectFormatFromName(name = '') {
  const lower = String(name).toLowerCase().replace(/\.gz$/, '');
  if (lower.endsWith('.bedgraph') || lower.endsWith('.bg')) return 'bedgraph';
  if (lower.endsWith('.bed') || lower.endsWith('.narrowpeak') || lower.endsWith('.broadpeak')) return 'bed';
  if (lower.endsWith('.gff3') || lower.endsWith('.gff') || lower.endsWith('.gtf')) return 'gff';
  if (lower.endsWith('.fa') || lower.endsWith('.fasta') || lower.endsWith('.fna')) return 'fasta';
  return null;
}

/** Detect genomic track format from filename and optional leading text lines. */
export function detectTrackFormat(name = '', sampleText = '') {
  const byName = detectFormatFromName(name);
  if (byName) return byName;

  const lines = String(sampleText).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines.slice(0, 20)) {
    if (line.startsWith('>')) return 'fasta';
    if (line.startsWith('##gff-version')) return 'gff';
    if (/^track\b[^\n]*type=bedGraph/i.test(line)) return 'bedgraph';
    if (line.startsWith('#') || line.startsWith('track ') || line.startsWith('browser ')) continue;
    const cols = line.split('\t');
    if (cols.length >= 9 && isGenomicCoordString(cols[3]) && isGenomicCoordString(cols[4])) return 'gff';
    if (cols.length === 4 && isGenomicCoordString(cols[1]) && isGenomicCoordString(cols[2]) && Number.isFinite(Number(cols[3]))) {
      return 'bedgraph';
    }
    if (cols.length >= 3 && isGenomicCoordString(cols[1]) && isGenomicCoordString(cols[2])) return 'bed';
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
      const wsIdx = trimmed.search(/\s/);
      if (wsIdx > 0) {
        const key = trimmed.slice(0, wsIdx);
        let val = trimmed.slice(wsIdx).trim();
        if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
          val = val.slice(1, -1);
        } else if (val.startsWith('"')) {
          val = val.slice(1);
        } else if (val.endsWith('"')) {
          val = val.slice(0, -1);
        }
        if (!val.includes('"')) attrs[key] = val;
      }
    }
  }
  const parents = rawParents.length > 0
    ? rawParents
    : (attrs.transcript_id ? [attrs.transcript_id] : (attrs.gene_id ? [attrs.gene_id] : []));
  return { attrs, parents };
}

function createBedParser({ maxIntervals = MAX_DEFAULT_INTERVALS, name = 'track.bed' } = {}) {
  const intervals = [];
  const warnings = [];
  const chromBounds = new Map();
  let skipped = 0;
  let nonIntSkipped = 0;
  let scientificCoords = 0;
  let truncated = false;

  return {
    push(rawLine) {
      const raw = String(rawLine ?? '').trim();
      if (!raw || raw.startsWith('#') || raw.startsWith('track ') || raw.startsWith('track\t') || raw.startsWith('browser ')) {
        return true;
      }
      const cols = raw.includes('\t') ? raw.split('\t') : raw.split(/\s+/);
      if (cols.length < 3) {
        skipped += 1;
        return true;
      }
      const chrom = cols[0].trim();
      const startParsed = parseGenomicCoord(cols[1]);
      const endParsed = parseGenomicCoord(cols[2]);
      const start = startParsed.value;
      const end = endParsed.value;
      if (!chrom || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
        skipped += 1;
        if (!Number.isInteger(start) || !Number.isInteger(end)) nonIntSkipped += 1;
        return true;
      }
      if (intervals.length >= maxIntervals) {
        truncated = true;
        return false;
      }
      if (startParsed.scientific) scientificCoords += 1;
      if (endParsed.scientific) scientificCoords += 1;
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
        const blockCount = parseGenomicCoord(cols[9]).value;
        const sizes = cols[10].split(',').filter(Boolean).map((n) => parseGenomicCoord(n).value);
        const starts = cols[11].split(',').filter(Boolean).map((n) => parseGenomicCoord(n).value);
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
      return true;
    },
    finish() {
      if (scientificCoords > 0) {
        warnings.push(`${name}: parsed ${scientificCoords.toLocaleString()} scientific-notation coordinate(s) as integers.`);
      }
      if (skipped > 0) {
        const detail = nonIntSkipped > 0 ? ` (${nonIntSkipped.toLocaleString()} with non-integer coordinates)` : '';
        warnings.push(`${name}: skipped ${skipped} malformed BED line(s)${detail}.`);
      }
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
    },
  };
}

/**
 * Parse BED3–BED12 text into validated 0-based half-open intervals.
 */
export function parseBed(text, options = {}) {
  const parser = createBedParser(options);
  const lines = String(text ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!parser.push(lines[i])) break;
  }
  return parser.finish();
}

function createBedGraphParser({ maxIntervals = MAX_DEFAULT_INTERVALS, name = 'signal.bedgraph' } = {}) {
  const bins = [];
  const warnings = [];
  const chromBounds = new Map();
  let skipped = 0;
  let nonIntSkipped = 0;
  let scientificCoords = 0;
  let truncated = false;
  let minVal = Infinity;
  let maxVal = -Infinity;

  return {
    push(rawLine) {
      const raw = String(rawLine ?? '').trim();
      if (!raw || raw.startsWith('#') || raw.startsWith('track ') || raw.startsWith('track\t') || raw.startsWith('browser ')) {
        return true;
      }
      const cols = raw.split(/\s+/);
      if (cols.length < 4) {
        skipped += 1;
        return true;
      }
      const chrom = cols[0];
      const startParsed = parseGenomicCoord(cols[1]);
      const endParsed = parseGenomicCoord(cols[2]);
      const start = startParsed.value;
      const end = endParsed.value;
      const value = Number(cols[3]);
      if (!chrom || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || !Number.isFinite(value)) {
        skipped += 1;
        if (!Number.isInteger(start) || !Number.isInteger(end)) nonIntSkipped += 1;
        return true;
      }
      if (bins.length >= maxIntervals) {
        truncated = true;
        return false;
      }
      if (startParsed.scientific) scientificCoords += 1;
      if (endParsed.scientific) scientificCoords += 1;
      bins.push({ chrom, start, end, value });
      if (value < minVal) minVal = value;
      if (value > maxVal) maxVal = value;
      const prev = chromBounds.get(chrom);
      if (!prev || end > prev) chromBounds.set(chrom, end);
      return true;
    },
    finish() {
      if (scientificCoords > 0) {
        warnings.push(`${name}: parsed ${scientificCoords.toLocaleString()} scientific-notation coordinate(s) as integers.`);
      }
      if (skipped > 0) {
        const detail = nonIntSkipped > 0 ? ` (${nonIntSkipped.toLocaleString()} with non-integer coordinates)` : '';
        warnings.push(`${name}: skipped ${skipped} malformed bedGraph line(s)${detail}.`);
      }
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
    },
  };
}

/**
 * Parse bedGraph (`chrom start end value`) into validated 0-based half-open signal bins.
 */
export function parseBedGraph(text, options = {}) {
  const parser = createBedGraphParser(options);
  const lines = String(text ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!parser.push(lines[i])) break;
  }
  return parser.finish();
}

function createGff3Parser({ maxIntervals = MAX_DEFAULT_INTERVALS, name = 'annotations.gff3' } = {}) {
  const features = [];
  const warnings = [];
  const chromBounds = new Map();
  let skipped = 0;
  let nonIntSkipped = 0;
  let scientificCoords = 0;
  let truncated = false;

  return {
    push(rawLine) {
      const raw = String(rawLine ?? '').trim();
      if (!raw) return true;
      if (raw === '##FASTA') return false;
      if (raw.startsWith('#')) return true;
      const cols = raw.split('\t');
      if (cols.length < 9) {
        skipped += 1;
        return true;
      }
      const chrom = cols[0];
      const source = cols[1];
      const type = cols[2];
      const startParsed = parseGenomicCoord(cols[3]);
      const endParsed = parseGenomicCoord(cols[4]);
      const start1 = startParsed.value;
      const end1 = endParsed.value;
      if (!chrom || !Number.isInteger(start1) || !Number.isInteger(end1) || start1 < 1 || end1 < start1) {
        skipped += 1;
        if (!Number.isInteger(start1) || !Number.isInteger(end1)) nonIntSkipped += 1;
        return true;
      }
      if (features.length >= maxIntervals) {
        truncated = true;
        return false;
      }
      if (startParsed.scientific) scientificCoords += 1;
      if (endParsed.scientific) scientificCoords += 1;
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
      return true;
    },
    finish() {
      if (scientificCoords > 0) {
        warnings.push(`${name}: parsed ${scientificCoords.toLocaleString()} scientific-notation coordinate(s) as integers.`);
      }
      if (skipped > 0) {
        const detail = nonIntSkipped > 0 ? ` (${nonIntSkipped.toLocaleString()} with non-integer coordinates)` : '';
        warnings.push(`${name}: skipped ${skipped} malformed GFF/GTF line(s)${detail}.`);
      }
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
    },
  };
}

/**
 * Parse GFF3/GTF annotations (1-based closed `[start, end]`) into 0-based half-open intervals.
 */
export function parseGff3(text, options = {}) {
  const parser = createGff3Parser(options);
  const lines = String(text ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!parser.push(lines[i])) break;
  }
  return parser.finish();
}

function createFastaTracksParser({ maxBp = MAX_DEFAULT_FASTA_BP, name = 'reference.fa' } = {}) {
  const records = [];
  const warnings = [];
  let current = null;
  let totalBp = 0;
  let truncated = false;

  function pushHeader(headerText) {
    if (current) records.push({ ...current, sequence: current.chunks.join('') });
    const header = String(headerText ?? '').trim();
    const chrom = header.split(/\s+/)[0] || `contig_${records.length + 1}`;
    current = { chrom, description: header, chunks: [], length: 0 };
  }

  function pushSequenceFragment(fragment) {
    if (!current) return true;
    const raw = /\s/.test(fragment) ? fragment.replace(/\s+/g, '') : fragment;
    if (!raw.length) return true;
    if (totalBp + raw.length > maxBp) {
      const remain = Math.max(0, maxBp - totalBp);
      if (remain > 0) {
        current.chunks.push(raw.slice(0, remain).toUpperCase());
        current.length += remain;
        totalBp += remain;
      }
      truncated = true;
      return false;
    }
    current.chunks.push(raw.toUpperCase());
    current.length += raw.length;
    totalBp += raw.length;
    return true;
  }

  return {
    pushHeader,
    pushSequenceFragment,
    push(rawLine) {
      const line = String(rawLine ?? '').trim();
      if (!line) return true;
      if (line.startsWith('>')) {
        pushHeader(line.slice(1));
        return true;
      }
      return pushSequenceFragment(line);
    },
    finish() {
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
    },
  };
}

/**
 * Parse a FASTA file into contig sequence records (capped to protect browser memory).
 */
export function parseFastaTracks(text, options = {}) {
  const parser = createFastaTracksParser(options);
  const lines = String(text ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!parser.push(lines[i])) break;
  }
  return parser.finish();
}

function createTrackParser(format, options) {
  if (format === 'bedgraph') return createBedGraphParser(options);
  if (format === 'gff') return createGff3Parser(options);
  if (format === 'fasta') return createFastaTracksParser(options);
  return createBedParser(options);
}

function consumeFastaChunk(chunkText, state, parser, maxLineBytes, signal) {
  let pos = 0;
  while (pos < chunkText.length) {
    signal?.throwIfAborted();
    if (state.inHeader) {
      const nl = chunkText.indexOf('\n', pos);
      if (nl === -1) {
        state.headerBuf += chunkText.slice(pos);
        if (state.headerBuf.length > maxLineBytes) {
          throw new GenomicsLimitError(`Single line exceeds ${maxLineBytes} byte limit`);
        }
        return true;
      }
      state.headerBuf += chunkText.slice(pos, nl);
      if (state.headerBuf.endsWith('\r')) state.headerBuf = state.headerBuf.slice(0, -1);
      if (state.headerBuf.length > maxLineBytes) {
        throw new GenomicsLimitError(`Single line exceeds ${maxLineBytes} byte limit`);
      }
      parser.pushHeader(state.headerBuf);
      state.headerBuf = '';
      state.inHeader = false;
      state.atLineStart = true;
      pos = nl + 1;
      continue;
    }
    if (state.atLineStart) {
      while (pos < chunkText.length) {
        const ch = chunkText.charCodeAt(pos);
        if (ch === 32 || ch === 9 || ch === 13 || ch === 10) pos += 1;
        else break;
      }
      if (pos >= chunkText.length) return true;
      if (chunkText.charCodeAt(pos) === 62) {
        state.inHeader = true;
        state.atLineStart = false;
        pos += 1;
        continue;
      }
      state.atLineStart = false;
    }
    const nl = chunkText.indexOf('\n', pos);
    const end = nl === -1 ? chunkText.length : nl;
    if (!parser.pushSequenceFragment(chunkText.slice(pos, end))) return false;
    if (nl === -1) return true;
    state.atLineStart = true;
    pos = nl + 1;
  }
  return true;
}

async function streamParseTrack(file, options = {}, { allowFormats = null } = {}) {
  const rawName = typeof file === 'string' ? (options.name || '') : (file?.name || options.name || '');
  let format = options.format || detectFormatFromName(rawName);
  if (format && allowFormats && !allowFormats.has(format)) {
    format = null;
  }
  const canBeFasta = !allowFormats || allowFormats.has('fasta');
  const effectiveMaxBytes = options.maxDecompressedBytes !== undefined
    ? options.maxDecompressedBytes
    : DEFAULT_MAX_DECOMPRESSED_BYTES;
  const maxLineBytes = options.maxLineBytes !== undefined ? options.maxLineBytes : DEFAULT_MAX_LINE_BYTES;

  let decompressedBytes = 0;
  let hitByteLimit = false;
  let stoppedEarly = false;
  let parser = format
    ? createTrackParser(format, { ...options, name: rawName || `track.${format}` })
    : null;
  const buffered = [];
  let nonEmptyCount = 0;

  let fastaMode = format === 'fasta';
  const fastaState = { atLineStart: true, inHeader: false, headerBuf: '' };
  const decoder = new TextDecoder('utf-8');
  let carry = '';
  let firstChunk = true;
  let checkedFastaSniff = Boolean(format) || !canBeFasta;

  const byteCounter = new TextEncoder();
  function checkLineLength(line) {
    if (line.length > maxLineBytes || (line.length * 3 > maxLineBytes && byteCounter.encode(line).byteLength > maxLineBytes)) {
      throw new GenomicsLimitError(`Single line exceeds ${maxLineBytes} byte limit`);
    }
  }

  function pushLine(line) {
    if (!parser) {
      buffered.push(line);
      const trimmed = line.trim();
      if (trimmed) {
        nonEmptyCount += 1;
        const isMeta = trimmed.startsWith('#') || trimmed.startsWith('track ') || trimmed.startsWith('track\t') || trimmed.startsWith('browser ');
        if (!isMeta || nonEmptyCount >= 20) {
          let detected = detectTrackFormat(rawName, buffered.join('\n'));
          if (allowFormats && !allowFormats.has(detected)) detected = 'bed';
          format = detected;
          parser = createTrackParser(format, { ...options, name: rawName || `track.${format}` });
          for (const prev of buffered) {
            if (!parser.push(prev)) {
              buffered.length = 0;
              return false;
            }
          }
          buffered.length = 0;
        }
      }
      return true;
    }
    return parser.push(line);
  }

  function feedLinesFromText(text) {
    carry += text;
    let start = 0;
    let newline = carry.indexOf('\n', start);
    while (newline !== -1) {
      options.signal?.throwIfAborted();
      let line = carry.slice(start, newline);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      checkLineLength(line);
      if (!pushLine(line)) return false;
      start = newline + 1;
      newline = carry.indexOf('\n', start);
    }
    carry = carry.slice(start);
    checkLineLength(carry);
    return true;
  }

  const streamOpts = {
    maxDecompressedBytes: effectiveMaxBytes,
    signal: options.signal,
    truncateAtLimit: true,
    onDecompressedBytes: (n) => {
      decompressedBytes = n;
    },
    onTruncated: () => {
      hitByteLimit = true;
    },
  };

  for await (const bytes of streamDecodedChunks(file, streamOpts)) {
    options.signal?.throwIfAborted();
    let chunkText = decoder.decode(bytes, { stream: true });
    if (firstChunk) {
      firstChunk = false;
      if (chunkText.startsWith('\uFEFF')) chunkText = chunkText.slice(1);
    }
    if (!checkedFastaSniff) {
      const probe = carry + chunkText;
      let i = 0;
      while (i < probe.length) {
        const ch = probe.charCodeAt(i);
        if (ch === 32 || ch === 9 || ch === 13 || ch === 10) i += 1;
        else break;
      }
      if (i < probe.length) {
        checkedFastaSniff = true;
        if (probe.charCodeAt(i) === 62) {
          fastaMode = true;
          format = 'fasta';
          parser = createFastaTracksParser({ ...options, name: rawName || 'track.fasta' });
          carry = '';
          if (!consumeFastaChunk(probe, fastaState, parser, maxLineBytes, options.signal)) {
            stoppedEarly = true;
            break;
          }
          continue;
        }
      }
    }
    if (fastaMode) {
      if (!consumeFastaChunk(chunkText, fastaState, parser, maxLineBytes, options.signal)) {
        stoppedEarly = true;
        break;
      }
      continue;
    }
    if (!feedLinesFromText(chunkText)) {
      stoppedEarly = true;
      break;
    }
  }

  options.signal?.throwIfAborted();
  if (!stoppedEarly && hitByteLimit) {
    throw makeBudgetExceededError(effectiveMaxBytes);
  }

  if (!stoppedEarly) {
    const tail = decoder.decode();
    if (fastaMode) {
      if (tail && !consumeFastaChunk(tail, fastaState, parser, maxLineBytes, options.signal)) {
        stoppedEarly = true;
      }
      if (!stoppedEarly && fastaState.inHeader) {
        let hdr = fastaState.headerBuf;
        if (hdr.endsWith('\r')) hdr = hdr.slice(0, -1);
        checkLineLength(hdr);
        parser.pushHeader(hdr);
      }
    } else {
      if (tail) feedLinesFromText(tail);
      if (carry.length > 0) {
        let finalLine = carry;
        if (finalLine.endsWith('\r')) finalLine = finalLine.slice(0, -1);
        checkLineLength(finalLine);
        pushLine(finalLine);
      }
    }
  }

  if (!parser) {
    let detected = detectTrackFormat(rawName, buffered.join('\n'));
    if (allowFormats && !allowFormats.has(detected)) detected = 'bed';
    format = detected;
    parser = createTrackParser(format, { ...options, name: rawName || `track.${format}` });
    for (const prev of buffered) {
      if (!parser.push(prev)) break;
    }
  }

  return { ...parser.finish(), decompressedBytes };
}

/** Parse any supported text genomic track (BED, bedGraph, GFF3/GTF, FASTA), plain or gzipped. */
export async function parseTrackFile(file, options = {}) {
  return streamParseTrack(file, options);
}

const INTERVAL_FORMATS = new Set(['bed', 'gff']);

/** Parse BED or GFF3/GTF into normalized interval records for interval algebra. */
export async function parseIntervalFile(file, options = {}) {
  const name = typeof file === 'string' ? (options.name || 'intervals.bed') : (file?.name || options.name || 'intervals.bed');
  if (typeof file === 'string') {
    const format = detectTrackFormat(name, file);
    if (format === 'gff') {
      const parsed = parseGff3(file, { ...options, name });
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
    return parseBed(file, { ...options, name });
  }

  const parsed = await streamParseTrack(file, { ...options, name }, { allowFormats: INTERVAL_FORMATS });
  if (parsed.format === 'gff') {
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
  return parsed;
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
  matchChrPrefix = true,
} = {}) {
  const minBp = Math.max(1, Number.isFinite(minOverlapBp) ? Math.floor(minOverlapBp) : 1);
  const cap = Math.max(1, Number.isFinite(maxOutput) ? Math.floor(maxOutput) : MAX_DEFAULT_INTERVALS);
  const effectiveB = matchChrPrefix ? harmonizeTrackChroms(trackA, trackB).trackB : trackB;
  const groupsA = groupByKey(trackA, strandSpecific);
  const groupsB = groupByKey(effectiveB, strandSpecific);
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
export function subtractIntervals(trackA, trackB, { strandSpecific = false, matchChrPrefix = true } = {}) {
  const effectiveB = matchChrPrefix ? harmonizeTrackChroms(trackA, trackB).trackB : trackB;
  const groupsA = groupByKey(trackA, strandSpecific);
  const mergedB = mergeIntervals(effectiveB, { mergeDistance: 0, strandSpecific });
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
export function complementIntervals(trackA, { chromBounds = null, matchChrPrefix = true } = {}) {
  const effectiveBounds = chromBounds && matchChrPrefix
    ? harmonizeChromBounds(trackA, chromBounds).chromBounds
    : chromBounds;
  const merged = mergeIntervals(trackA, { mergeDistance: 0, strandSpecific: false });
  const byChrom = groupByKey(merged, false);
  const out = [];

  const allChroms = new Set(byChrom.keys());
  if (effectiveBounds) {
    for (const c of Object.keys(effectiveBounds)) allChroms.add(c);
  }
  const sortedChroms = [...allChroms].sort(compareChroms);

  for (const chrom of sortedChroms) {
    const list = byChrom.get(chrom) || [];
    const maxEnd = effectiveBounds && Object.hasOwn(effectiveBounds, chrom)
      ? Math.max(0, effectiveBounds[chrom])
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
  matchChrPrefix = true,
} = {}) {
  const effectiveB = matchChrPrefix ? harmonizeTrackChroms(trackA, trackB).trackB : trackB;
  const mergedA = mergeIntervals(trackA, { mergeDistance: 0, strandSpecific });
  const mergedB = mergeIntervals(effectiveB, { mergeDistance: 0, strandSpecific });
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
