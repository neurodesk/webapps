import { GenomicsFormatError, GenomicsLimitError, streamLines } from './io.js';

export const DEFAULT_VCF_OPTIONS = {
  maxRecords: 500000,
  maxPreviewRows: 5000,
  maxHeaderLines: 10000,
  maxDecompressedBytes: 256 * 1024 * 1024,
  passOnly: false,
  minQual: null,
  minDepth: null,
  variantTypes: null,
  chrom: '',
  regionStart: null,
  regionEnd: null,
  search: '',
};

const TRANSITIONS = new Set(['A>G', 'G>A', 'C>T', 'T>C']);

export function classifyAllele(ref, alt) {
  if (!alt || alt === '*' || alt === '.') return 'other';
  if (alt.startsWith('<') && alt.endsWith('>')) return 'sv';
  if (alt.includes('[') || alt.includes(']')) return 'bnd';
  if (ref.length === 1 && alt.length === 1) return 'snv';
  if (ref.length === alt.length) return 'mnv';
  if (ref.length < alt.length) return 'ins';
  return 'del';
}

export function isTransition(ref, alt) {
  return ref.length === 1 && alt.length === 1 && TRANSITIONS.has(`${ref.toUpperCase()}>${alt.toUpperCase()}`);
}

export function parseInfoField(infoStr) {
  const out = {};
  if (!infoStr || infoStr === '.') return out;
  for (const token of infoStr.split(';')) {
    if (!token) continue;
    const eq = token.indexOf('=');
    if (eq === -1) {
      out[token] = true;
    } else {
      out[token.slice(0, eq)] = token.slice(eq + 1);
    }
  }
  return out;
}

function parseGenotypeCounts(formatStr, sampleCols, sampleStats) {
  const keys = formatStr.split(':');
  const gtIdx = keys.indexOf('GT');
  const dpIdx = keys.indexOf('DP');
  const gqIdx = keys.indexOf('GQ');
  let het = 0;
  let homAlt = 0;
  let homRef = 0;
  let missing = 0;
  let maxGq = null;

  for (let i = 0; i < sampleCols.length; i++) {
    const fields = sampleCols[i].split(':');
    const st = sampleStats[i];
    if (gtIdx !== -1) {
      const gt = fields[gtIdx] ?? '.';
      const alleles = gt.split(/[|/]/);
      if (alleles.some((a) => a === '.' || a === '')) {
        missing += 1;
        st.missing += 1;
      } else if (alleles.every((a) => a === '0')) {
        homRef += 1;
        st.homRef += 1;
      } else if (new Set(alleles).size === 1) {
        homAlt += 1;
        st.homAlt += 1;
      } else {
        het += 1;
        st.het += 1;
      }
    }
    if (dpIdx !== -1) {
      const dp = Number(fields[dpIdx]);
      if (Number.isFinite(dp) && dp >= 0) {
        st.dpSum += dp;
        st.dpCount += 1;
      }
    }
    if (gqIdx !== -1) {
      const gq = Number(fields[gqIdx]);
      if (Number.isFinite(gq) && gq >= 0) {
        st.gqSum += gq;
        st.gqCount += 1;
        if (maxGq === null || gq > maxGq) maxGq = gq;
      }
    }
  }
  return { het, homAlt, homRef, missing, maxGq };
}

function makeHistogram(maxBin, binWidth) {
  return { binWidth, counts: new Uint32Array(Math.ceil(maxBin / binWidth) + 1) };
}

function addHistogram(hist, value) {
  if (!Number.isFinite(value) || value < 0) return;
  const idx = Math.min(hist.counts.length - 1, Math.floor(value / hist.binWidth));
  hist.counts[idx] += 1;
}

function serializeHistogram(hist) {
  const out = [];
  for (let i = 0; i < hist.counts.length; i++) {
    if (hist.counts[i] > 0) {
      out.push({ binStart: i * hist.binWidth, binEnd: (i + 1) * hist.binWidth, count: hist.counts[i] });
    }
  }
  return out;
}

/**
 * Stream a VCF (or gzip/BGZF VCF) file, compute bcftools-stats-style summaries,
 * apply typed filters, and collect a bounded preview window plus exportable lines.
 */
export async function analyzeVcf(source, options = {}) {
  const opts = { ...DEFAULT_VCF_OPTIONS, ...options };
  const allowedTypes = opts.variantTypes?.length ? new Set(opts.variantTypes) : null;
  const searchLower = (opts.search || '').trim().toLowerCase();
  const chromFilter = (opts.chrom || '').trim();

  const headerLines = [];
  let fileFormat = '';
  let samples = [];
  let sawColumnHeader = false;
  let sampleStats = [];

  let totalRecords = 0;
  let matchedRecords = 0;
  let passRecords = 0;
  let multiallelicRecords = 0;
  let transitions = 0;
  let transversions = 0;
  let truncatedByLimit = false;
  const typeCounts = { snv: 0, mnv: 0, ins: 0, del: 0, sv: 0, bnd: 0, other: 0 };
  const filterCounts = new Map();
  const chromCounts = new Map();
  const qualHist = makeHistogram(200, 5);
  const dpHist = makeHistogram(200, 5);
  const preview = [];
  const filteredLines = [];

  for await (const line of streamLines(source, {
    maxDecompressedBytes: opts.maxDecompressedBytes,
    signal: opts.signal,
  })) {
    if (!line) continue;
    if (line.startsWith('##')) {
      if (headerLines.length >= opts.maxHeaderLines) {
        throw new GenomicsLimitError(`VCF header exceeds ${opts.maxHeaderLines} lines`);
      }
      headerLines.push(line);
      if (line.startsWith('##fileformat=')) {
        fileFormat = line.slice('##fileformat='.length).trim();
      }
      continue;
    }
    if (line.startsWith('#CHROM')) {
      const cols = line.split('\t');
      if (cols.length < 8) {
        throw new GenomicsFormatError('VCF #CHROM header must have at least 8 tab-delimited columns');
      }
      sawColumnHeader = true;
      headerLines.push(line);
      samples = cols.slice(9);
      sampleStats = samples.map((name) => ({
        name,
        het: 0,
        homAlt: 0,
        homRef: 0,
        missing: 0,
        dpSum: 0,
        dpCount: 0,
        gqSum: 0,
        gqCount: 0,
      }));
      continue;
    }
    if (!sawColumnHeader) {
      throw new GenomicsFormatError('Missing #CHROM header line before VCF variant records');
    }

    if (totalRecords >= opts.maxRecords) {
      truncatedByLimit = true;
      break;
    }

    const cols = line.split('\t');
    if (cols.length < 8) {
      throw new GenomicsFormatError(`Malformed VCF record with ${cols.length} columns`);
    }

    const chrom = cols[0];
    const pos = Number(cols[1]);
    if (!Number.isInteger(pos) || pos < 1) {
      throw new GenomicsFormatError(`Invalid VCF position "${cols[1]}" on ${chrom}`);
    }
    const id = cols[2];
    const ref = cols[3];
    const alts = cols[4].split(',');
    const qual = cols[5] === '.' ? null : Number(cols[5]);
    const filter = cols[6];
    const info = parseInfoField(cols[7]);
    const dp = info.DP !== undefined ? Number(info.DP) : null;
    const primaryType = classifyAllele(ref, alts[0]);

    totalRecords += 1;

    if (opts.passOnly && filter !== 'PASS' && filter !== '.') continue;
    if (opts.minQual !== null && (qual === null || !Number.isFinite(qual) || qual < opts.minQual)) continue;
    if (opts.minDepth !== null && (dp === null || !Number.isFinite(dp) || dp < opts.minDepth)) continue;
    if (chromFilter && chrom !== chromFilter) continue;
    if (opts.regionStart !== null && pos < opts.regionStart) continue;
    if (opts.regionEnd !== null && pos > opts.regionEnd) continue;
    if (allowedTypes && !alts.some((alt) => allowedTypes.has(classifyAllele(ref, alt)))) continue;
    if (searchLower) {
      const hay = `${chrom}:${pos} ${id} ${ref} ${cols[4]} ${filter} ${cols[7]}`.toLowerCase();
      if (!hay.includes(searchLower)) continue;
    }

    matchedRecords += 1;
    if (filter === 'PASS' || filter === '.') passRecords += 1;
    if (alts.length > 1) multiallelicRecords += 1;
    filterCounts.set(filter, (filterCounts.get(filter) ?? 0) + 1);
    chromCounts.set(chrom, (chromCounts.get(chrom) ?? 0) + 1);
    if (qual !== null && Number.isFinite(qual)) addHistogram(qualHist, qual);
    if (dp !== null && Number.isFinite(dp)) addHistogram(dpHist, dp);

    for (const alt of alts) {
      const kind = classifyAllele(ref, alt);
      typeCounts[kind] += 1;
      if (kind === 'snv') {
        if (isTransition(ref, alt)) transitions += 1;
        else transversions += 1;
      }
    }

    let gtSummary = null;
    if (samples.length > 0 && cols.length >= 10) {
      gtSummary = parseGenotypeCounts(cols[8], cols.slice(9, 9 + samples.length), sampleStats);
    }

    if (preview.length < opts.maxPreviewRows) {
      preview.push({
        chrom,
        pos,
        id,
        ref,
        alt: cols[4],
        type: primaryType,
        qual,
        filter,
        dp: dp !== null && Number.isFinite(dp) ? dp : null,
        af: info.AF !== undefined ? Number(String(info.AF).split(',')[0]) : null,
        het: gtSummary?.het ?? 0,
        homAlt: gtSummary?.homAlt ?? 0,
        missing: gtSummary?.missing ?? 0,
      });
      filteredLines.push(line);
    }
  }

  if (!sawColumnHeader) {
    throw new GenomicsFormatError('No #CHROM header found in VCF input', 'EMPTY_VCF');
  }

  const samplesOut = sampleStats.map((s) => ({
    name: s.name,
    het: s.het,
    homAlt: s.homAlt,
    homRef: s.homRef,
    missing: s.missing,
    hetHomRatio: s.homAlt > 0 ? s.het / s.homAlt : null,
    meanDp: s.dpCount > 0 ? s.dpSum / s.dpCount : null,
    meanGq: s.gqCount > 0 ? s.gqSum / s.gqCount : null,
  }));

  const chromosomes = [...chromCounts.entries()].map(([chrom, count]) => ({ chrom, count }));
  const filters = [...filterCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => ({ name, count }));

  return {
    fileFormat: fileFormat || 'VCF',
    headerLineCount: headerLines.length,
    sampleCount: samples.length,
    totalRecords,
    matchedRecords,
    passRecords,
    multiallelicRecords,
    transitions,
    transversions,
    tsTvRatio: transversions > 0 ? transitions / transversions : null,
    typeCounts,
    chromosomes,
    filters,
    qualHistogram: serializeHistogram(qualHist),
    dpHistogram: serializeHistogram(dpHist),
    samples: samplesOut,
    preview,
    previewTruncated: matchedRecords > preview.length,
    truncatedByLimit,
    headerLines,
    filteredLines,
  };
}

/** Build a filtered VCF text file from an analyzeVcf result. */
export function buildFilteredVcf(result) {
  return `${[...result.headerLines, ...result.filteredLines].join('\n')}\n`;
}
