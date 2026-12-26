import { GenomicsFormatError, GenomicsLimitError, streamLines } from './io.js';

export const DEFAULT_VCF_OPTIONS = {
  maxRecords: 500000,
  maxPreviewRows: 5000,
  maxExportBytes: 64 * 1024 * 1024,
  maxHeaderLines: 10000,
  maxDecompressedBytes: Infinity,
  passOnly: false,
  includeUnfiltered: false,
  minQual: null,
  minDepth: null,
  variantTypes: null,
  chrom: '',
  regionStart: null,
  regionEnd: null,
  search: '',
};

const CANONICAL_BASES = new Set(['A', 'C', 'G', 'T']);
const TRANSITIONS = new Set(['A>G', 'G>A', 'C>T', 'T>C']);

export function classifyAllele(ref, alt) {
  if (!alt || alt === '*' || alt === '.') return 'other';
  if (alt === '<NON_REF>' || alt === '<*>') return 'other';
  if (alt.startsWith('<') && alt.endsWith('>')) return 'sv';
  if (alt.includes('[') || alt.includes(']')) return 'bnd';
  if (ref.length === 1 && alt.length === 1) return 'snv';
  if (ref.length === alt.length) return 'mnv';
  if (ref.length < alt.length) return 'ins';
  return 'del';
}

export function isCanonicalSnv(ref, alt) {
  if (ref.length !== 1 || alt.length !== 1) return false;
  const r = ref.toUpperCase();
  const a = alt.toUpperCase();
  return CANONICAL_BASES.has(r) && CANONICAL_BASES.has(a) && r !== a;
}

export function isTransition(ref, alt) {
  if (!isCanonicalSnv(ref, alt)) return false;
  return TRANSITIONS.has(`${ref.toUpperCase()}>${alt.toUpperCase()}`);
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

export function extractFormatDepth(formatStr, sampleCols) {
  if (!formatStr || !sampleCols.length) return null;
  const keys = formatStr.split(':');
  const dpIdx = keys.indexOf('DP');
  if (dpIdx === -1) return null;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < sampleCols.length; i++) {
    const fields = sampleCols[i].split(':');
    const raw = fields[dpIdx];
    if (!raw || raw === '.') continue;
    const dp = Number(raw);
    if (Number.isFinite(dp) && dp >= 0) {
      sum += dp;
      count += 1;
    }
  }
  return count > 0 ? sum : null;
}

function parseGenotypeCounts(formatStr, sampleCols, sampleStats) {
  const keys = formatStr.split(':');
  const gtIdx = keys.indexOf('GT');
  const dpIdx = keys.indexOf('DP');
  const gqIdx = keys.indexOf('GQ');
  let het = 0;
  let homAlt = 0;
  let homRef = 0;
  let haploidAlt = 0;
  let haploidRef = 0;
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
      } else if (alleles.length === 1) {
        if (alleles[0] === '0') {
          haploidRef += 1;
          st.haploidRef += 1;
        } else {
          haploidAlt += 1;
          st.haploidAlt += 1;
        }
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
      const rawDp = fields[dpIdx];
      const dp = rawDp && rawDp !== '.' ? Number(rawDp) : NaN;
      if (Number.isFinite(dp) && dp >= 0) {
        st.dpSum += dp;
        st.dpCount += 1;
      }
    }
    if (gqIdx !== -1) {
      const rawGq = fields[gqIdx];
      const gq = rawGq && rawGq !== '.' ? Number(rawGq) : NaN;
      if (Number.isFinite(gq) && gq >= 0) {
        st.gqSum += gq;
        st.gqCount += 1;
        if (maxGq === null || gq > maxGq) maxGq = gq;
      }
    }
  }
  return { het, homAlt, homRef, haploidAlt, haploidRef, missing, maxGq };
}

function makeHistogram(maxBin, binWidth) {
  return { maxBin, binWidth, counts: new Uint32Array(Math.ceil(maxBin / binWidth) + 1) };
}

function addHistogram(hist, value) {
  if (!Number.isFinite(value) || value < 0) return;
  const idx = Math.min(hist.counts.length - 1, Math.floor(value / hist.binWidth));
  hist.counts[idx] += 1;
}

function serializeHistogram(hist) {
  const out = [];
  const lastIdx = hist.counts.length - 1;
  for (let i = 0; i < hist.counts.length; i++) {
    if (hist.counts[i] > 0) {
      const binStart = i * hist.binWidth;
      const overflow = i === lastIdx;
      out.push({
        binStart,
        binEnd: overflow ? null : (i + 1) * hist.binWidth,
        overflow,
        label: overflow ? `${binStart}+` : `${binStart}-${(i + 1) * hist.binWidth}`,
        count: hist.counts[i],
      });
    }
  }
  return out;
}

/**
 * Stream a VCF (or gzip/BGZF VCF) file, compute bcftools-stats-style summaries,
 * apply typed filters, and collect a bounded preview window plus complete matched
 * export lines (up to maxRecords and maxExportBytes).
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
  let unfilteredRecords = 0;
  let skippedByUnfiltered = 0;
  let multiallelicRecords = 0;
  let transitions = 0;
  let transversions = 0;
  let truncatedByLimit = false;
  let exportTruncated = false;
  let exportBytes = 0;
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
    onRawBytes: opts.onRawBytes,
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
        haploidAlt: 0,
        haploidRef: 0,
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
    if (samples.length > 0 && cols.length !== 9 + samples.length) {
      throw new GenomicsFormatError(
        `VCF sample column mismatch: header declares ${samples.length} sample(s) (expected ${9 + samples.length} columns), found ${cols.length}`,
      );
    }
    if (samples.length === 0 && cols.length !== 8) {
      throw new GenomicsFormatError(
        `VCF column mismatch: 8-column header declares no samples, but record has ${cols.length} columns`,
      );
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
    const infoDp = info.DP !== undefined && info.DP !== '.' ? Number(info.DP) : NaN;
    const sampleCols = samples.length > 0 ? cols.slice(9, 9 + samples.length) : [];
    const dp = Number.isFinite(infoDp) && infoDp >= 0
      ? infoDp
      : extractFormatDepth(cols[8], sampleCols);
    const primaryType = classifyAllele(ref, alts[0]);

    totalRecords += 1;

    if (opts.passOnly) {
      const okFilter = filter === 'PASS' || (opts.includeUnfiltered && filter === '.');
      if (!okFilter) {
        if (filter === '.') skippedByUnfiltered += 1;
        continue;
      }
    }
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
    if (filter === 'PASS') passRecords += 1;
    else if (filter === '.') unfilteredRecords += 1;
    if (alts.length > 1) multiallelicRecords += 1;
    filterCounts.set(filter, (filterCounts.get(filter) ?? 0) + 1);
    chromCounts.set(chrom, (chromCounts.get(chrom) ?? 0) + 1);
    if (qual !== null && Number.isFinite(qual)) addHistogram(qualHist, qual);
    if (dp !== null && Number.isFinite(dp)) addHistogram(dpHist, dp);

    for (const alt of alts) {
      const kind = classifyAllele(ref, alt);
      typeCounts[kind] += 1;
      if (kind === 'snv' && isCanonicalSnv(ref, alt)) {
        if (isTransition(ref, alt)) transitions += 1;
        else transversions += 1;
      }
    }

    let gtSummary = null;
    if (samples.length > 0) {
      gtSummary = parseGenotypeCounts(cols[8], sampleCols, sampleStats);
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
        haploidAlt: gtSummary?.haploidAlt ?? 0,
        missing: gtSummary?.missing ?? 0,
      });
    }

    const lineBytes = line.length + 1;
    if (!exportTruncated && exportBytes + lineBytes <= opts.maxExportBytes) {
      filteredLines.push(line);
      exportBytes += lineBytes;
    } else {
      exportTruncated = true;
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
    haploidAlt: s.haploidAlt,
    haploidRef: s.haploidRef,
    missing: s.missing,
    hetHomRatio: s.homAlt > 0 ? s.het / s.homAlt : null,
    meanDp: s.dpCount > 0 ? s.dpSum / s.dpCount : null,
    meanGq: s.gqCount > 0 ? s.gqSum / s.gqCount : null,
  }));

  const chromosomes = [...chromCounts.entries()].map(([chrom, count]) => ({ chrom, count }));
  const filters = [...filterCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => ({ name, count }));

  const warnings = [];
  if (truncatedByLimit) {
    warnings.push(`Partial scan: stopped at max records limit (${opts.maxRecords.toLocaleString()} records).`);
  }
  if (exportTruncated) {
    warnings.push(`Filtered VCF export reached ${opts.maxExportBytes} byte buffer cap (${filteredLines.length.toLocaleString()} of ${matchedRecords.toLocaleString()} matched records retained).`);
  }
  if (opts.passOnly && opts.includeUnfiltered && unfilteredRecords > 0) {
    warnings.push(`Kept ${unfilteredRecords.toLocaleString()} record(s) with FILTER "." (no filters applied per the VCF specification).`);
  }
  if (totalRecords > 0 && matchedRecords === 0) {
    if (opts.passOnly && !opts.includeUnfiltered && skippedByUnfiltered > 0) {
      warnings.push(
        `0 of ${totalRecords.toLocaleString()} record(s) matched active filters (${skippedByUnfiltered.toLocaleString()} have FILTER ".", meaning no filters were applied; disable PASS only to include them).`,
      );
    } else {
      const active = [];
      if (opts.passOnly) active.push(opts.includeUnfiltered ? 'PASS or .' : 'PASS only');
      if (opts.minQual !== null) active.push(`QUAL ≥ ${opts.minQual}`);
      if (opts.minDepth !== null) active.push(`DP ≥ ${opts.minDepth}`);
      if (chromFilter) active.push(`chrom = ${chromFilter}`);
      if (opts.regionStart !== null || opts.regionEnd !== null) active.push('region');
      if (searchLower) active.push(`search = "${searchLower}"`);
      const filterDesc = active.length ? ` (${active.join(', ')})` : '';
      warnings.push(`0 of ${totalRecords.toLocaleString()} scanned record(s) matched the active filters${filterDesc}; relax filters to view variants.`);
    }
  }

  return {
    fileFormat: fileFormat || 'VCF',
    headerLineCount: headerLines.length,
    sampleCount: samples.length,
    totalRecords,
    matchedRecords,
    exportedRecords: filteredLines.length,
    passRecords,
    unfilteredRecords,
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
    exportTruncated,
    truncatedByLimit,
    maxRecordsLimit: opts.maxRecords,
    appliedFilters: {
      passOnly: Boolean(opts.passOnly),
      includeUnfiltered: Boolean(opts.includeUnfiltered),
      minQual: opts.minQual,
      minDepth: opts.minDepth,
      chrom: chromFilter || null,
      search: searchLower || null,
    },
    warnings,
    headerLines,
    filteredLines,
  };
}

/** Build a filtered VCF text file from an analyzeVcf result, preserving header and filter provenance. */
export function buildFilteredVcf(result) {
  const metaHeader = result.headerLines.slice(0, -1);
  const colHeader = result.headerLines[result.headerLines.length - 1];
  const f = result.appliedFilters ?? {};
  const filterNote = [
    `passOnly=${Boolean(f.passOnly)}`,
    `minQual=${f.minQual ?? 'none'}`,
    `minDepth=${f.minDepth ?? 'none'}`,
    `chrom=${f.chrom ?? 'all'}`,
    `scanned=${result.totalRecords}`,
    `matched=${result.matchedRecords}`,
    `exported=${result.filteredLines.length}`,
    `truncated=${Boolean(result.truncatedByLimit || result.exportTruncated)}`,
  ].join(';');
  const provenanceLine = `##genomics_inspect_filter=<${filterNote}>`;
  const parts = [...metaHeader, provenanceLine, colHeader, ...result.filteredLines];
  return `${parts.join('\n')}\n`;
}
