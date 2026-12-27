import { GenomicsFormatError, GenomicsLimitError, readBoundedText, streamLines } from './io.js';
import { mottQualityTrim, parseAb1, reverseComplement } from './ab1.js';
import { parseSequenceRecord } from './genbank.js';
import { buildBamAndBaiBytes } from './indexed.js';
import corePkg from '../package.json' with { type: 'json' };

const MAX_READ_BASES = 50_000;
const MAX_TOTAL_READ_BASES = 20_000_000;
const MAX_DP_CELLS = 16_000_000;
const UTF8_ENCODER = new TextEncoder();

function validateReadName(raw, fallback) {
  const token = String(raw || '').trim().split(/\s+/)[0] || fallback;
  if (!token || token === '*' || !/^[!-?A-~]+$/.test(token)) {
    throw new GenomicsFormatError(`Invalid SAM/BAM read identifier "${token.slice(0, 48)}".`);
  }
  if (UTF8_ENCODER.encode(token).byteLength > 254) {
    throw new GenomicsFormatError(`Read identifier "${token.slice(0, 48)}…" exceeds BAM 254-byte QNAME limit.`);
  }
  return token;
}

function escapeVcfInfoValue(val) {
  return String(val ?? '')
    .replace(/%/g, '%25')
    .replace(/;/g, '%3B')
    .replace(/=/g, '%3D')
    .replace(/,/g, '%2C')
    .replace(/\s+/g, '%20');
}

function normalizeFeatureSegments(f, L) {
  if (Array.isArray(f.segments) && f.segments.length > 0) {
    return f.segments
      .map((s) => ({
        start: Math.max(0, Math.min(L, (s.start ?? 1) - 1)),
        end: Math.max(0, Math.min(L, s.end ?? L)),
      }))
      .filter((s) => s.end > s.start);
  }
  const s0 = Math.max(0, Math.min(L, (f.start ?? 1) - 1));
  const e0 = Math.max(0, Math.min(L, f.end ?? L));
  if (e0 >= s0) {
    return e0 > s0 ? [{ start: s0, end: e0 }] : [];
  }
  const out = [];
  if (s0 < L) out.push({ start: s0, end: L });
  if (e0 > 0) out.push({ start: 0, end: e0 });
  return out;
}

const BASE_TO_2BIT = new Int8Array(128).fill(-1);
BASE_TO_2BIT[65] = 0; // A
BASE_TO_2BIT[97] = 0;
BASE_TO_2BIT[67] = 1; // C
BASE_TO_2BIT[99] = 1;
BASE_TO_2BIT[71] = 2; // G
BASE_TO_2BIT[103] = 2;
BASE_TO_2BIT[84] = 3; // T
BASE_TO_2BIT[116] = 3;

const CIGAR_CHARS = 'MIDNSHP=X';

function isAb1Buffer(bytes) {
  return bytes && bytes.byteLength >= 4
    && bytes[0] === 65 && bytes[1] === 66 && bytes[2] === 73 && bytes[3] === 70; // "ABIF"
}

function cigarToString(ops) {
  if (!ops || !ops.length) return '*';
  let out = '';
  for (let i = 0; i < ops.length; i++) {
    out += `${ops[i][1]}${CIGAR_CHARS[ops[i][0]] || 'M'}`;
  }
  return out;
}

function pushCigarOp(ops, op, len) {
  if (len <= 0) return;
  if (ops.length > 0 && ops[ops.length - 1][0] === op) {
    ops[ops.length - 1][1] += len;
  } else {
    ops.push([op, len]);
  }
}

/**
 * Parse reference sequences from FASTA (`.fa`/`.fasta`/`.fna`/`.gz`) or GenBank (`.gb`/`.gbk`/`.gbff`/`.gz`).
 * Returns normalized `{ refs: [{ id, name, length, sequence, circular, features }], warnings }`.
 */
export async function parseReferenceSequences(source, { maxTotalBases = 5_000_000, signal } = {}) {
  if (!source) throw new GenomicsFormatError('Load a reference FASTA or GenBank sequence file first.');
  const text = typeof source === 'string'
    ? source
    : await readBoundedText(source, { maxDecompressedBytes: 32 * 1024 * 1024, signal });
  const trimmed = text.trimStart();
  if (!trimmed) throw new GenomicsFormatError('Reference sequence file is empty.');

  // GenBank format detection
  if (/^LOCUS\s+/m.test(trimmed.slice(0, 1024))) {
    const rec = parseSequenceRecord(text);
    const seq = rec.sequence.toUpperCase().replace(/[^ACGTN]/g, 'N');
    if (seq.length === 0) throw new GenomicsFormatError('GenBank reference contains 0 bases.');
    if (seq.length > maxTotalBases) {
      throw new GenomicsLimitError(`Reference length (${seq.length.toLocaleString()} bp) exceeds ${maxTotalBases.toLocaleString()} bp browser mapping limit.`);
    }
    return {
      refs: [{
        id: 0,
        name: rec.name || 'reference',
        length: seq.length,
        sequence: seq,
        circular: rec.topology === 'circular',
        features: rec.features || [],
      }],
      warnings: [],
    };
  }

  // Multi-FASTA parser
  const refs = [];
  let curName = null;
  let curChunks = [];
  let totalBases = 0;
  const seenNames = new Set();

  function flushContig() {
    if (!curName) return;
    const seq = curChunks.join('').toUpperCase().replace(/[^ACGTN]/g, 'N');
    if (seq.length > 0) {
      totalBases += seq.length;
      if (totalBases > maxTotalBases) {
        throw new GenomicsLimitError(`Total reference length (${totalBases.toLocaleString()} bp) exceeds ${maxTotalBases.toLocaleString()} bp browser mapping limit.`);
      }
      let safeName = curName;
      let suffix = 2;
      while (seenNames.has(safeName)) {
        safeName = `${curName}_${suffix++}`;
      }
      seenNames.add(safeName);
      refs.push({
        id: refs.length,
        name: safeName,
        length: seq.length,
        sequence: seq,
        circular: false,
        features: [],
      });
    }
    curName = null;
    curChunks = [];
  }

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith(';')) continue;
    if (line.startsWith('>')) {
      flushContig();
      const token = line.slice(1).trim().split(/\s+/)[0] || `contig_${refs.length + 1}`;
      curName = token;
    } else if (curName !== null) {
      curChunks.push(line.replace(/\s+/g, ''));
    } else if (/^[ACGTNacgtn]+$/.test(line)) {
      curName = 'reference';
      curChunks.push(line);
    }
  }
  flushContig();

  if (!refs.length) {
    throw new GenomicsFormatError('No valid FASTA or GenBank reference sequences found.');
  }
  return { refs, warnings: [] };
}

/**
 * Parse sequencing reads from one or more FASTQ (`.fq`/`.fastq`/`.gz`), FASTA, or binary Sanger `.ab1` files.
 */
export async function parseReadInputs(sources, {
  maxReads = 50_000,
  maxReadBases = MAX_READ_BASES,
  maxTotalReadBases = MAX_TOTAL_READ_BASES,
  trimSanger = true,
  signal,
} = {}) {
  const list = Array.isArray(sources) ? sources.filter(Boolean) : (sources ? [sources] : []);
  if (!list.length) throw new GenomicsFormatError('Load at least one FASTQ, FASTA, or Sanger .ab1 read file.');

  const reads = [];
  const warnings = [];
  let truncatedByReads = false;
  let truncatedByBases = false;
  let skippedLongReads = 0;
  let maxSkippedLen = 0;
  let totalBases = 0;

  const pushRead = (entry) => {
    if (entry.seq.length > maxReadBases) {
      skippedLongReads += 1;
      if (entry.seq.length > maxSkippedLen) maxSkippedLen = entry.seq.length;
      return 'skip';
    }
    if (reads.length >= maxReads) {
      truncatedByReads = true;
      return 'stop_reads';
    }
    if (totalBases + entry.seq.length > maxTotalReadBases) {
      if (reads.length === 0) {
        throw new GenomicsLimitError(
          `Read "${entry.name}" (${entry.seq.length.toLocaleString()} bp) exceeds ${maxTotalReadBases.toLocaleString()} bp browser mapping limit.`,
        );
      }
      truncatedByBases = true;
      return 'stop_bases';
    }
    totalBases += entry.seq.length;
    reads.push(entry);
    return 'ok';
  };

  for (const src of list) {
    signal?.throwIfAborted();
    if (truncatedByReads || truncatedByBases) break;
    if (reads.length >= maxReads) {
      truncatedByReads = true;
      break;
    }

    // Check binary AB1 first (guard against strings, whose .slice() is also a function)
    let headBytes = null;
    if (src instanceof Uint8Array) {
      headBytes = src.subarray(0, 4);
    } else if (src instanceof ArrayBuffer) {
      headBytes = new Uint8Array(src, 0, Math.min(4, src.byteLength));
    } else if (typeof src !== 'string' && typeof src?.slice === 'function') {
      headBytes = new Uint8Array(await src.slice(0, 4).arrayBuffer());
    }

    if (headBytes && isAb1Buffer(headBytes)) {
      const buf = src instanceof Uint8Array
        ? src
        : src instanceof ArrayBuffer
          ? new Uint8Array(src)
          : new Uint8Array(await src.arrayBuffer());
      const ab1 = parseAb1(buf);
      let seq = ab1.sequence.toUpperCase();
      let quals = (ab1.hasQualities && ab1.qualities?.length === seq.length)
        ? Array.from(ab1.qualities)
        : null;
      if (trimSanger && quals && seq.length > 20) {
        const trim = mottQualityTrim(quals, 0.05, { hasQualities: true });
        if (trim.end > trim.start + 15) {
          seq = seq.slice(trim.start, trim.end);
          quals = quals.slice(trim.start, trim.end);
        }
      }
      const rawName = (src.name || ab1.sampleName || `sanger_${reads.length + 1}`).replace(/\s+/g, '_');
      const cleanName = validateReadName(rawName, `sanger_${reads.length + 1}`);
      if (seq.length >= 15) {
        pushRead({
          name: cleanName,
          seq: seq.replace(/[^ACGTN]/g, 'N'),
          quals: quals ? Uint8Array.from(quals, (q) => Math.max(0, Math.min(93, Math.round(q)))) : null,
          sourceKind: 'ab1',
        });
      }
      continue;
    }

    // Streaming text FASTQ or FASTA
    let mode = null;
    let fqState = 0;
    let curName = '';
    let curSeq = '';
    let curSeqLen = 0;
    let skipCurFastq = false;
    let faChunks = [];
    let curFastaLen = 0;
    let skipCurFasta = false;

    const flushFastaRead = () => {
      if (!curName) return 'ok';
      let status = 'ok';
      if (skipCurFasta) {
        skippedLongReads += 1;
        if (curFastaLen > maxSkippedLen) maxSkippedLen = curFastaLen;
        status = 'skip';
      } else {
        const seq = faChunks.join('').toUpperCase().replace(/[^ACGTN]/g, 'N');
        if (seq.length > 0) {
          status = pushRead({
            name: curName,
            seq,
            quals: null,
            sourceKind: 'fasta',
          });
        }
      }
      curName = '';
      faChunks = [];
      curFastaLen = 0;
      skipCurFasta = false;
      return status;
    };

    const textSrc = typeof src === 'string' ? UTF8_ENCODER.encode(src) : src;
    const streamByteCap = Math.max(256 * 1024 * 1024, maxTotalReadBases * 6);
    let lineNo = 0;
    for await (const rawLine of streamLines(textSrc, { maxDecompressedBytes: streamByteCap, signal })) {
      lineNo += 1;
      const rawNoCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      const line = rawNoCr.trim();
      if (mode === null) {
        if (!line) continue;
        if (line.startsWith('@')) mode = 'fastq';
        else if (line.startsWith('>')) mode = 'fasta';
        else throw new GenomicsFormatError(`Unrecognized read format on line ${lineNo}: expected FASTQ (@) or FASTA (>).`);
      }

      if (mode === 'fastq') {
        if (fqState === 0) {
          if (!line) continue;
          if (!rawNoCr.startsWith('@')) {
            throw new GenomicsFormatError(`Malformed FASTQ header on line ${lineNo}: expected "@".`);
          }
          curName = validateReadName(rawNoCr.slice(1), `read_${reads.length + 1}`);
          fqState = 1;
        } else if (fqState === 1) {
          if (/\s/.test(rawNoCr)) {
            throw new GenomicsFormatError(`Whitespace inside FASTQ sequence for read "${curName}" on line ${lineNo}.`);
          }
          curSeqLen = rawNoCr.length;
          if (curSeqLen > maxReadBases) {
            skipCurFastq = true;
            curSeq = '';
          } else {
            skipCurFastq = false;
            curSeq = rawNoCr.toUpperCase().replace(/[^ACGTN]/g, 'N');
          }
          fqState = 2;
        } else if (fqState === 2) {
          if (!rawNoCr.startsWith('+')) {
            throw new GenomicsFormatError(`Malformed FASTQ separator for read "${curName}" on line ${lineNo}: expected "+".`);
          }
          fqState = 3;
        } else if (fqState === 3) {
          if (rawNoCr.length !== curSeqLen) {
            throw new GenomicsFormatError(
              `FASTQ quality length (${rawNoCr.length}) does not match sequence length (${curSeqLen}) for read "${curName}" on line ${lineNo}.`,
            );
          }
          if (skipCurFastq) {
            skippedLongReads += 1;
            if (curSeqLen > maxSkippedLen) maxSkippedLen = curSeqLen;
            skipCurFastq = false;
            fqState = 0;
            continue;
          }
          const len = curSeq.length;
          const quals = new Uint8Array(len);
          for (let i = 0; i < len; i++) {
            const code = rawNoCr.charCodeAt(i) - 33;
            if (code < 0 || code > 93) {
              throw new GenomicsFormatError(`Invalid Phred+33 quality character in read "${curName}" on line ${lineNo}.`);
            }
            quals[i] = code;
          }
          fqState = 0;
          if (len > 0) {
            const st = pushRead({ name: curName, seq: curSeq, quals, sourceKind: 'fastq' });
            if (st === 'stop_reads' || st === 'stop_bases') break;
          }
        }
      } else {
        if (!line) continue;
        if (line.startsWith('>')) {
          const st = flushFastaRead();
          if (st === 'stop_reads' || st === 'stop_bases') break;
          if (reads.length >= maxReads) {
            truncatedByReads = true;
            break;
          }
          curName = validateReadName(line.slice(1), `read_${reads.length + 1}`);
        } else if (curName) {
          const piece = line.replace(/\s+/g, '');
          curFastaLen += piece.length;
          if (curFastaLen > maxReadBases) {
            if (!skipCurFasta) {
              skipCurFasta = true;
              faChunks = [];
            }
          } else if (!skipCurFasta) {
            faChunks.push(piece);
          }
        }
      }
    }
    if (mode === 'fastq' && fqState !== 0) {
      throw new GenomicsFormatError(`Truncated FASTQ record "${curName}" at end of file.`);
    }
    if (mode === 'fasta' && !truncatedByReads && !truncatedByBases) flushFastaRead();
  }

  if (!reads.length) {
    if (skippedLongReads > 0) {
      throw new GenomicsLimitError(
        `All ${skippedLongReads.toLocaleString()} input read(s) exceeded the ${maxReadBases.toLocaleString()} bp browser alignment limit (longest ${maxSkippedLen.toLocaleString()} bp).`,
      );
    }
    throw new GenomicsFormatError('No valid sequencing reads found in the provided FASTQ/FASTA/AB1 file(s).');
  }
  if (skippedLongReads > 0) {
    warnings.push(
      `Skipped ${skippedLongReads.toLocaleString()} read(s) longer than ${maxReadBases.toLocaleString()} bp (longest ${maxSkippedLen.toLocaleString()} bp).`,
    );
  }
  if (truncatedByReads) {
    warnings.push(`Input reads exceeded ${maxReads.toLocaleString()} read cap; mapped the first ${maxReads.toLocaleString()} reads.`);
  }
  if (truncatedByBases) {
    warnings.push(
      `Input reads exceeded ${(maxTotalReadBases / 1_000_000).toFixed(0)} Mb (${maxTotalReadBases.toLocaleString()} bp) browser mapping limit; processed the first ${reads.length.toLocaleString()} reads (${totalBases.toLocaleString()} bp).`,
    );
  }
  return { reads, warnings, truncated: truncatedByReads || truncatedByBases, skippedLongReads };
}

/**
 * Extract `(k, w)` canonical minimizers from a DNA string using 2-bit integer hashing.
 * Returns arrays `{ hashes, positions, strands }` (strand 0 = forward, 1 = reverse complement).
 */
function extractMinimizers(seq, k, w) {
  const n = seq.length;
  if (n < k) return { hashes: [], positions: [], strands: [] };
  const mask = (1 << (2 * k)) - 1;
  const shift = 2 * (k - 1);
  let fwd = 0;
  let rev = 0;
  let validLen = 0;

  // Compute all k-mer hashes first (O(n))
  const nKmers = n - k + 1;
  const kmerHash = new Uint32Array(nKmers);
  const kmerStrand = new Uint8Array(nKmers);
  const kmerValid = new Uint8Array(nKmers);

  for (let i = 0; i < n; i++) {
    const c = seq.charCodeAt(i);
    const b = c < 128 ? BASE_TO_2BIT[c] : -1;
    if (b < 0) {
      validLen = 0;
      fwd = 0;
      rev = 0;
      continue;
    }
    fwd = ((fwd << 2) | b) & mask;
    rev = (rev >>> 2) | ((3 - b) << shift);
    validLen += 1;
    if (validLen >= k) {
      const idx = i - k + 1;
      let can;
      let st;
      if (fwd <= rev) {
        can = fwd;
        st = 0;
      } else {
        can = rev;
        st = 1;
      }
      // Thomas Wang 32-bit invertible hash to spread minimizers uniformly
      let h = can >>> 0;
      h = ((h + 0x7ed55d16) + (h << 12)) >>> 0;
      h = ((h ^ 0xc761c23c) ^ (h >>> 19)) >>> 0;
      h = ((h + 0x165667b1) + (h << 5)) >>> 0;
      h = ((h + 0xd3a2646c) ^ (h << 9)) >>> 0;
      h = ((h + 0xfd7046c5) + (h << 3)) >>> 0;
      h = ((h ^ 0xb55a4f09) ^ (h >>> 16)) >>> 0;
      kmerHash[idx] = h;
      kmerStrand[idx] = st;
      kmerValid[idx] = 1;
    }
  }

  const hashes = [];
  const positions = [];
  const strands = [];
  const win = Math.max(1, w);
  let lastPicked = -1;

  for (let i = 0; i <= nKmers - win; i++) {
    let bestH = 0xffffffff;
    let bestIdx = -1;
    for (let j = i; j < i + win; j++) {
      if (!kmerValid[j]) continue;
      const h = kmerHash[j];
      if (h < bestH) {
        bestH = h;
        bestIdx = j;
      }
    }
    if (bestIdx >= 0 && bestIdx !== lastPicked) {
      hashes.push(bestH);
      positions.push(bestIdx);
      strands.push(kmerStrand[bestIdx]);
      lastPicked = bestIdx;
    }
  }
  return { hashes, positions, strands };
}

/**
 * Build a minimizer seed index across reference contigs.
 * For circular contigs, appends a wrap-around tail so origin-spanning reads seed cleanly.
 */
function buildMinimizerIndex(refs, { k = 11, w = 5, maxHitsPerKmer = 60, circular = 'auto' } = {}) {
  const table = new Map();
  const indexedSeqs = [];

  for (let rId = 0; rId < refs.length; rId++) {
    const ref = refs[rId];
    const isCirc = circular === true ? true : circular === false ? false : Boolean(ref.circular);
    const wrapExt = isCirc ? Math.min(ref.length, 20_000) : 0;
    const seq = wrapExt > 0 ? ref.sequence + ref.sequence.slice(0, wrapExt) : ref.sequence;
    indexedSeqs.push({ seq, origLength: ref.length, circular: isCirc });

    const { hashes, positions, strands } = extractMinimizers(seq, k, w);
    for (let i = 0; i < hashes.length; i++) {
      const h = hashes[i];
      let bucket = table.get(h);
      if (!bucket) {
        bucket = [];
        table.set(h, bucket);
      }
      if (bucket.length <= maxHitsPerKmer) {
        // Pack (refId, pos, strand) compactly
        bucket.push({ refId: rId, pos: positions[i], strand: strands[i] });
      }
    }
  }

  // Drop overly repetitive minimizers to keep seeding fast
  for (const [h, bucket] of table.entries()) {
    if (bucket.length > maxHitsPerKmer) table.delete(h);
  }
  return { k, w, table, indexedSeqs };
}

/**
 * Banded affine-gap semi-global DP alignment of `query` against `refSlice` (free start/end gaps on `refSlice`).
 * Trims negative-scoring ends into SAM soft-clips (`S`) so adapter/unaligned flanks don't distort identity.
 */
function bandedSemiGlobalAlign(query, refSlice, {
  match = 2,
  mismatch = 4,
  gapOpen = 4,
  gapExtend = 2,
  bandWidth = 36,
  expectedDiag = null,
} = {}) {
  const m = query.length;
  const n = refSlice.length;
  if (m === 0 || n === 0) return null;

  // Offset centering query inside refSlice (refSlice is chosen around expected anchor offset)
  const rows = m + 1;
  const maxBandForBudget = Math.max(16, Math.floor((MAX_DP_CELLS / Math.max(1, rows) - 1) / 2));
  const band = Math.max(16, Math.min(bandWidth, maxBandForBudget, Math.max(m, n)));
  const NEG_INF = -1e9;
  const width = 2 * band + 1;
  if (rows * width > MAX_DP_CELLS) {
    throw new GenomicsLimitError(`Alignment DP matrix (${(rows * width).toLocaleString()} cells) exceeds ${MAX_DP_CELLS.toLocaleString()} cell browser limit.`);
  }
  // Center the DP band directly on the expected anchor diagonal (handles asymmetric boundary slices)
  const diagCenter = Number.isFinite(expectedDiag)
    ? Math.max(-m, Math.min(n, Math.round(expectedDiag)))
    : Math.floor((n - m) / 2);

  // Two-row DP buffers over band (fits in L1 cache); only trace needs full rows x stride
  const stride = width;
  let prevM = new Int32Array(stride).fill(NEG_INF);
  let prevI = new Int32Array(stride).fill(NEG_INF);
  let prevD = new Int32Array(stride).fill(NEG_INF);
  let currM = new Int32Array(stride);
  let currI = new Int32Array(stride);
  let currD = new Int32Array(stride);
  // Trace bits: state 0=M, 1=I (insertion in query), 2=D (deletion from ref)
  // Store prev state per (row, d) for each of the 3 matrices (2 bits each -> 1 byte)
  const trace = new Uint8Array(rows * stride);

  // Semi-global: free start anywhere along refSlice (i = 0 -> M[0][j] = 0)
  for (let d = 0; d < width; d++) {
    const j = diagCenter + d - band;
    if (j >= 0 && j <= n) {
      prevM[d] = 0;
    }
  }

  let bestScore = NEG_INF;
  let bestI = m;
  let bestJ = 0;
  let bestState = 0;

  for (let i = 1; i <= m; i++) {
    const qCh = query.charCodeAt(i - 1);
    const rowOff = i * stride;
    currM.fill(NEG_INF);
    currI.fill(NEG_INF);
    currD.fill(NEG_INF);

    const d0 = -(i + diagCenter) + band;
    if (d0 >= 0 && d0 < width) {
      currI[d0] = -(gapOpen + (i - 1) * gapExtend);
    }

    const jMin = Math.max(1, i + diagCenter - band);
    const jMax = Math.min(n, i + diagCenter + band);

    for (let j = jMin; j <= jMax; j++) {
      const d = j - (i + diagCenter) + band;
      const cell = rowOff + d;
      const rCh = refSlice.charCodeAt(j - 1);
      const sub = (qCh === rCh && qCh !== 78) ? match : -mismatch;

      // M(i, j): from (i-1, j-1) -> same diagonal d
      let mPrev = prevM[d];
      let mFrom = 0;
      if (prevI[d] > mPrev) {
        mPrev = prevI[d];
        mFrom = 1;
      }
      if (prevD[d] > mPrev) {
        mPrev = prevD[d];
        mFrom = 2;
      }
      let mVal = mPrev + sub;
      // Allow free local start if preceding score was negative (produces leading soft-clip)
      if (sub > mVal && i <= Math.floor(m * 0.35)) {
        mVal = sub;
        mFrom = 3; // restart
      }
      currM[d] = mVal;

      // I(i, j): insertion in query (consumes query base i, keeps ref j) -> from (i-1, j) -> diag d + 1
      let iVal = NEG_INF;
      let iFrom = 0;
      if (d + 1 < width) {
        const openI = prevM[d + 1] - gapOpen;
        const extI = prevI[d + 1] - gapExtend;
        if (openI >= extI) {
          iVal = openI;
          iFrom = 0;
        } else {
          iVal = extI;
          iFrom = 1;
        }
      }
      currI[d] = iVal;

      // D(i, j): deletion from ref (keeps query i, consumes ref j) -> from (i, j-1) -> diag d - 1
      let dVal = NEG_INF;
      let dFrom = 0;
      if (d - 1 >= 0) {
        const openD = currM[d - 1] - gapOpen;
        const extD = currD[d - 1] - gapExtend;
        if (openD >= extD) {
          dVal = openD;
          dFrom = 0;
        } else {
          dVal = extD;
          dFrom = 2;
        }
      }
      currD[d] = dVal;

      trace[cell] = (mFrom & 3) | ((iFrom & 3) << 2) | ((dFrom & 3) << 4);

      // End alignment either at end of query (i === m) or local peak near end
      if (i === m || i >= Math.floor(m * 0.65)) {
        if (mVal > bestScore) {
          bestScore = mVal;
          bestI = i;
          bestJ = j;
          bestState = 0;
        }
      }
    }

    let tmp = prevM;
    prevM = currM;
    currM = tmp;
    tmp = prevI;
    prevI = currI;
    currI = tmp;
    tmp = prevD;
    prevD = currD;
    currD = tmp;
  }

  if (bestScore <= 0) return null;

  // Traceback
  const revOps = [];
  let ci = bestI;
  let cj = bestJ;
  let st = bestState;
  const rightClip = m - bestI;
  let matches = 0;
  let mismatches = 0;
  let insertions = 0;
  let deletions = 0;

  while (ci > 0 && cj > 0) {
    const d = cj - (ci + diagCenter) + band;
    if (d < 0 || d >= width) break;
    const tr = trace[ci * stride + d];
    if (st === 0) {
      const from = tr & 3;
      const qCh = query.charCodeAt(ci - 1);
      const rCh = refSlice.charCodeAt(cj - 1);
      if (qCh === rCh && qCh !== 78) matches += 1;
      else mismatches += 1;
      pushCigarOp(revOps, 0, 1); // M
      ci -= 1;
      cj -= 1;
      if (from === 3) break; // local restart -> leading soft clip
      st = from;
    } else if (st === 1) {
      const from = (tr >> 2) & 3;
      insertions += 1;
      pushCigarOp(revOps, 1, 1); // I
      ci -= 1;
      st = from;
    } else {
      const from = (tr >> 4) & 3;
      deletions += 1;
      pushCigarOp(revOps, 2, 1); // D
      cj -= 1;
      st = from;
    }
  }

  const leftClip = ci;
  const cigarOps = [];
  if (leftClip > 0) pushCigarOp(cigarOps, 4, leftClip);
  for (let k = revOps.length - 1; k >= 0; k--) {
    pushCigarOp(cigarOps, revOps[k][0], revOps[k][1]);
  }
  if (rightClip > 0) pushCigarOp(cigarOps, 4, rightClip);

  const alignedCols = matches + mismatches + insertions + deletions;
  const identity = alignedCols > 0 ? matches / alignedCols : 0;

  return {
    score: bestScore,
    refOffset: cj,
    refEndOffset: bestJ,
    queryStart: leftClip,
    queryEnd: bestI,
    cigarOps,
    cigarStr: cigarToString(cigarOps),
    matches,
    mismatches,
    insertions,
    deletions,
    identity,
  };
}

/**
 * Detect large insertions and deletions directly from same-strand minimizer anchor clusters
 * on distinct circularized diagonals. Dimers and circular origin crossings share a single
 * modulo-L diagonal and produce zero false events; repeats and tandem arrays are suppressed
 * whenever a continuous cluster spans across the candidate junction.
 */
function detectAnchorSplitSvs(anchors, rInfo, k) {
  const L = rInfo.origLength;
  const isCircular = rInfo.circular;
  if (L < 120) return [];

  let count0 = 0;
  let count1 = 0;
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    if (a.refId !== 0 || a.rPos >= L) continue;
    if (a.strand === 0) count0 += 1;
    else count1 += 1;
  }
  const domStrand = count0 >= count1 ? 0 : 1;
  const domCount = domStrand === 0 ? count0 : count1;
  if (domCount < 8) return [];

  const strandAnchors = [];
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    if (a.refId !== 0 || a.rPos >= L || a.strand !== domStrand) continue;
    const rawDiag = a.rPos - a.qPos;
    const normDiag = isCircular ? (((rawDiag % L) + L) % L) : rawDiag;
    strandAnchors.push({ rPos: a.rPos, qPos: a.qPos, normDiag });
  }
  strandAnchors.sort((a, b) => (a.normDiag - b.normDiag) || (a.qPos - b.qPos));

  const svDiagTol = 25;
  const rawGroups = [];
  let gStart = 0;
  for (let i = 1; i <= strandAnchors.length; i++) {
    if (i === strandAnchors.length || (strandAnchors[i].normDiag - strandAnchors[i - 1].normDiag) > svDiagTol) {
      rawGroups.push(strandAnchors.slice(gStart, i));
      gStart = i;
    }
  }

  // Merge circular wrap-around clusters straddling normDiag = 0 / L
  if (isCircular && rawGroups.length >= 2) {
    const first = rawGroups[0];
    const last = rawGroups[rawGroups.length - 1];
    const wrapGap = L - last[last.length - 1].normDiag + first[0].normDiag;
    if (wrapGap <= svDiagTol) {
      rawGroups[0] = last.concat(first);
      rawGroups.pop();
    }
  }

  if (rawGroups.length < 2) return [];

  const good = [];
  for (const grp of rawGroups) {
    grp.sort((a, b) => (a.qPos - b.qPos) || (a.rPos - b.rPos));
    const unique = [];
    for (let i = 0; i < grp.length; i++) {
      if (unique.length === 0 || grp[i].qPos !== unique[unique.length - 1].qPos) {
        unique.push(grp[i]);
      }
    }
    if (unique.length < 4) continue;
    const firstA = unique[0];
    const lastA = unique[unique.length - 1];
    const qSpan = lastA.qPos - firstA.qPos;
    if (qSpan < 35) continue;
    good.push({
      count: unique.length,
      qMin: firstA.qPos,
      qMax: lastA.qPos,
      firstQ: firstA.qPos,
      firstR: firstA.rPos,
      lastQ: lastA.qPos,
      lastR: lastA.rPos,
    });
  }

  if (good.length < 2) return [];
  good.sort((a, b) => (a.qMin - b.qMin) || (b.count - a.count));

  const events = [];
  for (let i = 0; i < good.length; i++) {
    const c1 = good[i];
    for (let j = i + 1; j < good.length; j++) {
      const c2 = good[j];
      if (c1.qMax > c2.qMin + 30) continue;

      // Reject if a continuous cluster spans across the candidate junction (repeats / tandem arrays / duplications)
      let spanned = false;
      for (let m = 0; m < good.length; m++) {
        if (m === i || m === j) continue;
        const cs = good[m];
        if (cs.qMin <= c1.qMax - 30 && cs.qMax >= c2.qMin + 30 && cs.count >= Math.min(c1.count, c2.count)) {
          spanned = true;
          break;
        }
      }
      if (spanned) continue;

      // Only pair adjacent non-overlapping clusters along the read
      let hasBetween = false;
      for (let m = i + 1; m < j; m++) {
        const cm = good[m];
        if (cm.qMin >= c1.qMax - 20 && cm.qMax <= c2.qMin + 20) {
          hasBetween = true;
          break;
        }
      }
      if (hasBetween) continue;

      const qGap = c2.firstQ - (c1.lastQ + k);
      const rGapRaw = c2.firstR - (c1.lastR + k);
      let rGap;
      if (isCircular) {
        const mod = ((rGapRaw % L) + L) % L;
        rGap = mod >= L - 60 ? mod - L : mod;
      } else {
        rGap = rGapRaw;
      }

      const rawPos = c1.lastR + k;
      const pos = isCircular ? (((rawPos % L) + L) % L) : Math.max(0, Math.min(L - 1, rawPos));

      if (qGap >= 45 && rGap >= -45 && rGap <= 80) {
        const estSize = qGap - rGap;
        if (estSize >= 50) {
          events.push({ kind: 'INS', pos, size: estSize });
        }
      } else if (rGap >= 45 && rGap <= L - 100 && qGap >= -45 && qGap <= 80) {
        const estSize = rGap - qGap;
        if (estSize >= 50 && estSize <= L - 100) {
          events.push({ kind: 'DEL', pos, size: estSize });
        }
      }
    }
  }
  return events;
}

function formatEtaSuffix(elapsedMs, done, total) {
  if (done < 4 || elapsedMs < 2000 || done >= total) return '';
  const etaSec = Math.round(((elapsedMs / 1000) / done) * (total - done));
  if (etaSec < 5) return '';
  if (etaSec < 60) return ` (~${etaSec}s left)`;
  const mins = Math.floor(etaSec / 60);
  const secs = etaSec % 60;
  return secs > 0 ? ` (~${mins}m ${secs}s left)` : ` (~${mins}m left)`;
}

function boundedEditDistance(a, b, maxDist) {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Int32Array(n + 1);
  let curr = new Int32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    const lo = Math.max(1, i - maxDist);
    const hi = Math.min(n, i + maxDist);
    curr.fill(maxDist + 1);
    if (lo === 1) curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    let rowMin = curr[0];
    for (let j = lo; j <= hi; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      let val = prev[j - 1] + cost;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      if (del < val) val = del;
      if (ins < val) val = ins;
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function sliceRefWrapped(refSeq, L, isCircular, start, len) {
  if (len <= 0) return '';
  if (!isCircular) {
    return refSeq.slice(Math.max(0, start), Math.min(L, start + len));
  }
  let out = '';
  for (let t = 0; t < len; t++) {
    out += refSeq[((start + t) % L + L) % L];
  }
  return out;
}

function signedCircularDelta(aPos, bPos, L, isCircular) {
  let delta = bPos - aPos;
  if (isCircular) {
    if (delta > L / 2) delta -= L;
    else if (delta < -L / 2) delta += L;
  }
  return delta;
}

function insertionHaplotypeDistance(refSeq, L, isCircular, aPos, aSeq, bPos, bSeq, maxDist) {
  const delta = signedCircularDelta(aPos, bPos, L, isCircular);
  if (delta === 0) {
    return boundedEditDistance(aSeq, bSeq, maxDist);
  }
  const shift = Math.abs(delta);
  if (shift > 15) return maxDist + 1;
  let hapA;
  let hapB;
  if (delta > 0) {
    const bridge = sliceRefWrapped(refSeq, L, isCircular, aPos + 1, shift);
    hapA = `${aSeq}${bridge}`;
    hapB = `${bridge}${bSeq}`;
  } else {
    const bridge = sliceRefWrapped(refSeq, L, isCircular, bPos + 1, shift);
    hapA = `${bridge}${aSeq}`;
    hapB = `${bSeq}${bridge}`;
  }
  return boundedEditDistance(hapA, hapB, maxDist);
}

function shiftInsertionToAnchor(refSeq, L, isCircular, itemPos, itemSeq, targetPos) {
  const delta = signedCircularDelta(itemPos, targetPos, L, isCircular);
  if (delta === 0) return itemSeq;
  const shift = Math.abs(delta);
  if (shift >= itemSeq.length || shift > 15) return itemSeq;
  if (delta > 0) {
    const bridge = sliceRefWrapped(refSeq, L, isCircular, itemPos + 1, shift);
    return `${itemSeq}${bridge}`.slice(shift);
  }
  const bridge = sliceRefWrapped(refSeq, L, isCircular, targetPos + 1, shift);
  return `${bridge}${itemSeq}`.slice(0, itemSeq.length);
}

function homopolymerRunsEqual(a, b, minRunLen = 4) {
  let ia = 0;
  let ib = 0;
  const na = a.length;
  const nb = b.length;
  while (ia < na && ib < nb) {
    const ch = a[ia];
    if (ch !== b[ib]) return false;
    let ea = ia + 1;
    while (ea < na && a[ea] === ch) ea += 1;
    let eb = ib + 1;
    while (eb < nb && b[eb] === ch) eb += 1;
    const lenA = ea - ia;
    const lenB = eb - ib;
    if (lenA !== lenB && Math.max(lenA, lenB) < minRunLen) return false;
    ia = ea;
    ib = eb;
  }
  return ia === na && ib === nb;
}

function insertionHomopolymerEqual(refSeq, L, isCircular, aPos, aSeq, bPos, bSeq) {
  const delta = signedCircularDelta(aPos, bPos, L, isCircular);
  const shift = Math.abs(delta);
  if (shift > 15) return false;
  const lo = delta >= 0 ? aPos : bPos;
  const hi = delta >= 0 ? bPos : aPos;
  const leftFlank = sliceRefWrapped(refSeq, L, isCircular, lo, 1);
  const rightFlank = sliceRefWrapped(refSeq, L, isCircular, hi + 1, 1);
  if (delta === 0) {
    return homopolymerRunsEqual(`${leftFlank}${aSeq}${rightFlank}`, `${leftFlank}${bSeq}${rightFlank}`);
  }
  let hapA;
  let hapB;
  if (delta > 0) {
    const bridge = sliceRefWrapped(refSeq, L, isCircular, aPos + 1, shift);
    hapA = `${leftFlank}${aSeq}${bridge}${rightFlank}`;
    hapB = `${leftFlank}${bridge}${bSeq}${rightFlank}`;
  } else {
    const bridge = sliceRefWrapped(refSeq, L, isCircular, bPos + 1, shift);
    hapA = `${leftFlank}${bridge}${aSeq}${rightFlank}`;
    hapB = `${leftFlank}${bSeq}${bridge}${rightFlank}`;
  }
  return homopolymerRunsEqual(hapA, hapB);
}

function deletionsCanPool(refSeq, L, isCircular, s1, l1, s2, l2) {
  const delta = signedCircularDelta(s1, s2, L, isCircular);
  const overlap = Math.max(0, Math.min(l1, delta + l2) - Math.max(0, delta));
  if (overlap >= Math.max(l1, l2) * 0.5) return true;
  const shift = Math.abs(delta);
  if (l1 !== l2 || shift === 0 || shift > 15) return false;
  const lo = delta >= 0 ? s1 : s2;
  const win = sliceRefWrapped(refSeq, L, isCircular, lo, shift + l1);
  const off1 = delta >= 0 ? 0 : shift;
  const off2 = delta >= 0 ? shift : 0;
  return `${win.slice(0, off1)}${win.slice(off1 + l1)}` === `${win.slice(0, off2)}${win.slice(off2 + l2)}`;
}

function extractClipOut(seq, start, len, side, maxLen = 20) {
  const n = Math.min(len, maxLen);
  if (side === 'right') {
    return seq.slice(start, start + n);
  }
  let out = '';
  for (let t = 0; t < n; t++) {
    out += seq[start + len - 1 - t];
  }
  return out;
}

function clipOutSimilarity(a, b) {
  const lenA = a.length;
  const lenB = b.length;
  const minLen = Math.min(lenA, lenB);
  if (minLen < 12) return 0;
  let best = 0;
  for (let shift = -3; shift <= 3; shift++) {
    const startA = shift > 0 ? shift : 0;
    const startB = shift < 0 ? -shift : 0;
    const overlap = Math.min(lenA - startA, lenB - startB);
    if (overlap < 12) continue;
    let matches = 0;
    for (let t = 0; t < overlap; t++) {
      if (a.charCodeAt(startA + t) === b.charCodeAt(startB + t)) {
        matches += 1;
      }
    }
    const sim = matches / overlap;
    if (sim > best) best = sim;
  }
  return best;
}

/** Map a single read against a minimizer index, returning best alignment + second-best score for MAPQ. */
function alignSingleRead(read, index, {
  minSeedMatches = 2,
  matchScore = 2,
  mismatchPenalty = 4,
  gapOpen = 4,
  gapExtend = 2,
  bandWidth = 40,
  needMapq = true,
  onAnchorSvs = null,
} = {}) {
  const { k, w, table, indexedSeqs } = index;
  const qLen = read.seq.length;
  if (qLen < k) return null;

  const { hashes, positions, strands } = extractMinimizers(read.seq, k, w);
  const anchors = [];

  for (let i = 0; i < hashes.length; i++) {
    const hits = table.get(hashes[i]);
    if (!hits) continue;
    const qPos = positions[i];
    const qStr = strands[i];
    for (let j = 0; j < hits.length; j++) {
      const hit = hits[j];
      const relStrand = qStr === hit.strand ? 0 : 1; // 0 = '+', 1 = '-'
      const qCoord = relStrand === 0 ? qPos : (qLen - k - qPos);
      const diag = hit.pos - qCoord;
      anchors.push({ refId: hit.refId, strand: relStrand, diag, rPos: hit.pos, qPos: qCoord });
    }
  }

  if (onAnchorSvs && indexedSeqs.length === 1 && anchors.length >= 8) {
    const svEvents = detectAnchorSplitSvs(anchors, indexedSeqs[0], k);
    if (svEvents.length > 0) {
      onAnchorSvs(svEvents);
    }
  }

  const effectiveMinSeeds = qLen >= 4000
    ? Math.max(minSeedMatches, 6)
    : qLen >= 1500
      ? Math.max(minSeedMatches, 4)
      : minSeedMatches;
  if (anchors.length < effectiveMinSeeds) return null;

  const adaptiveBand = Math.min(400, Math.max(bandWidth, Math.ceil(qLen * 0.05) + 20));
  // Cluster anchors by (refId, strand, diagonal within tolerance)
  anchors.sort((a, b) => (a.refId - b.refId) || (a.strand - b.strand) || (a.diag - b.diag));
  const diagTol = Math.max(20, Math.min(adaptiveBand, Math.floor(qLen * 0.15)));
  const clusters = [];
  let cStart = 0;
  for (let i = 1; i <= anchors.length; i++) {
    const same = i < anchors.length
      && anchors[i].refId === anchors[i - 1].refId
      && anchors[i].strand === anchors[i - 1].strand
      && (anchors[i].diag - anchors[i - 1].diag) <= diagTol;
    if (!same) {
      const count = i - cStart;
      if (count >= effectiveMinSeeds) {
        // Median diagonal in cluster
        const mid = anchors[cStart + Math.floor(count / 2)];
        clusters.push({
          refId: mid.refId,
          strand: mid.strand,
          diag: mid.diag,
          minDiag: anchors[cStart].diag,
          maxDiag: anchors[i - 1].diag,
          count,
        });
      }
      cStart = i;
    }
  }
  if (!clusters.length) return null;

  clusters.sort((a, b) => b.count - a.count);
  const topCount = clusters[0].count;
  const minSecondaryCount = topCount >= 10
    ? Math.max(effectiveMinSeeds, Math.floor(topCount * 0.15))
    : effectiveMinSeeds;

  // Deduplicate circular wrap-around hits referring to the same physical locus
  const candidates = [];
  for (const cl of clusters) {
    if (candidates.length > 0 && cl.count < minSecondaryCount) break;
    const rInfo = indexedSeqs[cl.refId];
    const normDiag = rInfo.circular ? ((cl.diag % rInfo.origLength) + rInfo.origLength) % rInfo.origLength : cl.diag;
    const dup = candidates.some((c) => c.refId === cl.refId && c.strand === cl.strand
      && Math.abs(c.normDiag - normDiag) <= diagTol);
    if (!dup) {
      candidates.push({ ...cl, normDiag });
      if (candidates.length >= 4) break;
    }
  }

  let revSeq = null;
  let best = null;
  let secondScore = 0;

  const minScore = Math.max(24, Math.floor(qLen * matchScore * 0.35));

  for (let ci = 0; ci < candidates.length; ci++) {
    const cand = candidates[ci];
    const rInfo = indexedSeqs[cand.refId];
    const qSeq = cand.strand === 0 ? read.seq : (revSeq || (revSeq = reverseComplement(read.seq)));
    const clusterReach = Math.max(cand.diag - cand.minDiag, cand.maxDiag - cand.diag);
    const candBand = qLen > 2000
      ? Math.max(64, Math.min(adaptiveBand, clusterReach + 48))
      : adaptiveBand;
    const pad = Math.max(24, Math.min(candBand, 400));
    const winStart = Math.max(0, cand.diag - pad);
    const winEnd = Math.min(rInfo.seq.length, cand.diag + qLen + pad);
    if (winEnd <= winStart) continue;
    const refSlice = rInfo.seq.slice(winStart, winEnd);
    const aln = bandedSemiGlobalAlign(qSeq, refSlice, {
      match: matchScore,
      mismatch: mismatchPenalty,
      gapOpen,
      gapExtend,
      bandWidth: candBand,
      expectedDiag: cand.diag - winStart,
    });
    if (!aln || aln.score < minScore) continue;
    const fullStart = winStart + aln.refOffset;
    const fullEnd = winStart + aln.refEndOffset;

    if (!best || aln.score > best.score) {
      if (best) secondScore = Math.max(secondScore, best.score);
      best = {
        refId: cand.refId,
        strand: cand.strand === 0 ? '+' : '-',
        rawStart: fullStart,
        rawEnd: fullEnd,
        seq: qSeq,
        quals: read.quals === null ? null : (cand.strand === 0 ? read.quals : Uint8Array.from(read.quals).reverse()),
        ...aln,
      };
    } else if (aln.score > secondScore) {
      secondScore = aln.score;
    }

    if (ci === 0 && best && !needMapq && best.identity >= 0.80 && (best.queryEnd - best.queryStart) >= qLen * 0.70) {
      break;
    }
    if (ci === 1 && best && qLen > 2000 && best.identity >= 0.85) {
      break;
    }
  }

  if (!best) return null;

  // Minimap2-style MAPQ from primary vs secondary DP score ratio
  const ratio = secondScore > 0 ? Math.max(0, 1 - secondScore / best.score) : 1;
  const lenFactor = Math.min(1, best.score / (matchScore * 25));
  const mapq = Math.max(0, Math.min(60, Math.round(60 * ratio * lenFactor)));

  return { ...best, mapq, secondScore };
}

function buildIntegerProfile(events, length) {
  if (length <= 0) return [];
  const nBins = Math.min(240, length);
  const bins = Array.from({ length: nBins }, (_, idx) => ({
    start: Math.floor((idx * length) / nBins),
    end: Math.floor(((idx + 1) * length) / nBins),
    sumDepth: 0,
    sumBp: 0,
    maxDepth: 0,
  }));
  events.sort((a, b) => a[0] - b[0]);
  let depth = 0;
  let idx = 0;
  while (idx < events.length && events[idx][0] <= 0) {
    depth += events[idx][1];
    idx += 1;
  }
  let cursor = 0;
  const fillSeg = (segStart, segEnd, d) => {
    if (segEnd <= segStart) return;
    let b = Math.max(0, Math.min(nBins - 1, Math.floor((segStart * nBins) / length)));
    while (b > 0 && bins[b].start > segStart) b -= 1;
    while (b < nBins && bins[b].end <= segStart) b += 1;
    for (; b < nBins && bins[b].start < segEnd; b++) {
      const ov = Math.min(segEnd, bins[b].end) - Math.max(segStart, bins[b].start);
      if (ov <= 0) continue;
      bins[b].sumDepth += d * ov;
      bins[b].sumBp += ov;
      if (d > bins[b].maxDepth) bins[b].maxDepth = d;
    }
  };
  while (idx < events.length && events[idx][0] < length) {
    const pos = events[idx][0];
    if (pos > cursor) {
      fillSeg(cursor, pos, depth);
      cursor = pos;
    }
    while (idx < events.length && events[idx][0] === pos) {
      depth += events[idx][1];
      idx += 1;
    }
  }
  if (cursor < length) fillSeg(cursor, length, depth);
  return bins.map((b) => ({
    start: b.start,
    end: b.end,
    meanDepth: b.sumBp > 0 ? b.sumDepth / b.sumBp : 0,
    maxDepth: b.maxDepth,
  }));
}

function computeSegmentNm(refSeq, startPos, qSeq, cigarOps) {
  let r = startPos;
  let q = 0;
  let nm = 0;
  for (const [op, len] of cigarOps) {
    if (op === 4) {
      q += len;
    } else if (op === 1) {
      nm += len;
      q += len;
    } else if (op === 2) {
      nm += len;
      r += len;
    } else if (op === 3) {
      r += len;
    } else if (op === 0 || op === 7 || op === 8) {
      for (let t = 0; t < len; t++) {
        const rb = refSeq.charCodeAt(r + t);
        const qb = qSeq.charCodeAt(q + t);
        if (rb !== qb) nm += 1;
      }
      r += len;
      q += len;
    }
  }
  return nm;
}

function cigarRefSpan(cigarOps) {
  let span = 0;
  for (const [op, len] of cigarOps) {
    if (op === 0 || op === 2 || op === 3 || op === 7 || op === 8) span += len;
  }
  return span;
}

/**
 * Partition an alignment that crosses a circular reference origin (`pos + refSpan > refLen`)
 * into two SAMv1-compliant segments strictly inside `[0, refLen)`: primary `[pos1, refLen)`
 * and supplementary `[pos2, end2)` with complementary soft-clips.
 */
function splitCircularAlignment(refSeq, pos1, qSeq, cigarOps) {
  const L = refSeq.length;
  const qLen = qSeq.length;
  const ops1 = [];
  const ops2 = [];
  let rPos = pos1;
  let qPos = 0;
  let qEnd1 = 0;
  let qStart2 = -1;
  let pos2 = -1;
  let crossed = false;

  for (const [op, len] of cigarOps) {
    if (op === 4) {
      if (!crossed && ops1.length === 0) {
        pushCigarOp(ops1, 4, len);
        qPos += len;
        qEnd1 = qPos;
      } else if (crossed) {
        pushCigarOp(ops2, 4, len);
        qPos += len;
      } else {
        // Trailing soft-clip before crossing (unlikely if alignment crossed)
        pushCigarOp(ops1, 4, len);
        qPos += len;
        qEnd1 = qPos;
      }
      continue;
    }
    if (op === 1) {
      if (!crossed) {
        pushCigarOp(ops1, 1, len);
        qPos += len;
        qEnd1 = qPos;
      } else {
        if (qStart2 < 0) qStart2 = qPos;
        if (pos2 < 0) pos2 = rPos - L;
        pushCigarOp(ops2, 1, len);
        qPos += len;
      }
      continue;
    }
    if (op === 0 || op === 7 || op === 8) {
      if (!crossed && rPos + len <= L) {
        pushCigarOp(ops1, op, len);
        rPos += len;
        qPos += len;
        qEnd1 = qPos;
        if (rPos === L) crossed = true;
      } else if (!crossed && rPos < L && rPos + len > L) {
        const pre = L - rPos;
        const post = len - pre;
        if (pre > 0) {
          pushCigarOp(ops1, op, pre);
          qPos += pre;
          qEnd1 = qPos;
        }
        crossed = true;
        qStart2 = qPos;
        pos2 = 0;
        if (post > 0) {
          pushCigarOp(ops2, op, post);
          qPos += post;
        }
        rPos += len;
      } else {
        crossed = true;
        if (qStart2 < 0) qStart2 = qPos;
        if (pos2 < 0) pos2 = rPos - L;
        pushCigarOp(ops2, op, len);
        rPos += len;
        qPos += len;
      }
      continue;
    }
    if (op === 2 || op === 3) {
      if (!crossed && rPos + len <= L) {
        pushCigarOp(ops1, op, len);
        rPos += len;
        if (rPos === L) crossed = true;
      } else if (!crossed && rPos < L && rPos + len > L) {
        const post = rPos + len - L;
        crossed = true;
        qStart2 = qPos;
        pos2 = post;
        rPos += len;
      } else {
        crossed = true;
        if (pos2 < 0) {
          pos2 = (rPos - L) + len;
        } else {
          pushCigarOp(ops2, op, len);
        }
        rPos += len;
      }
    }
  }

  // Strip trailing D/N on ops1 and leading D/N on ops2
  while (ops1.length > 0 && (ops1[ops1.length - 1][0] === 2 || ops1[ops1.length - 1][0] === 3)) {
    ops1.pop();
  }
  while (ops2.length > 0 && (ops2[0][0] === 2 || ops2[0][0] === 3)) {
    const [, dl] = ops2.shift();
    if (pos2 >= 0) pos2 += dl;
  }

  const tailClip1 = qLen - qEnd1;
  if (tailClip1 > 0) pushCigarOp(ops1, 4, tailClip1);
  const fullOps2 = [];
  if (qStart2 > 0) pushCigarOp(fullOps2, 4, qStart2);
  for (const [op, len] of ops2) pushCigarOp(fullOps2, op, len);

  const hasAligned1 = ops1.some(([op]) => op === 0 || op === 7 || op === 8);
  const hasAligned2 = fullOps2.some(([op]) => op === 0 || op === 7 || op === 8);
  const span1 = cigarRefSpan(ops1);
  const span2 = cigarRefSpan(fullOps2);

  if (!hasAligned1 || !hasAligned2 || pos2 < 0 || pos2 + span2 > L || pos1 + span1 > L) {
    return null;
  }

  return {
    primary: {
      pos: pos1,
      end: pos1 + span1,
      cigar: ops1,
      cigarStr: cigarToString(ops1),
      nm: computeSegmentNm(refSeq, pos1, qSeq, ops1),
    },
    supplementary: {
      pos: pos2,
      end: pos2 + span2,
      cigar: fullOps2,
      cigarStr: cigarToString(fullOps2),
      nm: computeSegmentNm(refSeq, pos2, qSeq, fullOps2),
    },
  };
}

/**
 * Serialize mapped alignments into SAM v1.6 text.
 */
export function serializeSam(refs, alignments, { programVersion = corePkg.version } = {}) {
  const lines = ['@HD\tVN:1.6\tSO:coordinate'];
  for (const r of refs) {
    lines.push(`@SQ\tSN:${r.name}\tLN:${r.length}`);
  }
  lines.push(`@PG\tID:read-mapper\tPN:SciGet Read Mapper\tVN:${programVersion}`);
  const sorted = [...alignments].sort((a, b) => {
    const ra = a.mapped ? a.refId : 0x7fffffff;
    const rb = b.mapped ? b.refId : 0x7fffffff;
    return (ra - rb) || (a.pos - b.pos);
  });
  for (const a of sorted) {
    const rname = a.mapped ? a.refName : '*';
    const pos1 = a.mapped ? a.pos + 1 : 0;
    const cigar = a.mapped ? a.cigarStr : '*';
    const qualStr = a.quals ? Array.from(a.quals, (q) => String.fromCharCode(Math.min(126, q + 33))).join('') : '*';
    const nmVal = Number.isInteger(a.nm) ? a.nm : (a.mismatches + a.insertions + a.deletions);
    const saTag = a.sa ? `\tSA:Z:${a.sa}` : '';
    const tags = a.mapped ? `\tNM:i:${nmVal}\tAS:i:${a.score}${saTag}` : '';
    lines.push(`${a.name}\t${a.flag}\t${rname}\t${pos1}\t${a.mapq}\t${cigar}\t*\t0\t0\t${a.seq}\t${qualStr}${tags}`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Map FASTQ/FASTA/AB1 sequencing reads to a local FASTA/GenBank reference using a minimizer
 * seed-chain-and-extend aligner, returning alignment QC, integer-binned coverage profile,
 * SAM text, and spec-compliant coordinate-sorted BAM + BAI binary files.
 */
export async function mapReadsToReference(referenceSource, readSources, {
  k = 11,
  w = 5,
  minMapq = 0,
  circular = false,
  maxReads = 50_000,
  signal,
  onProgress,
} = {}) {
  const kUse = Math.max(7, Math.min(15, Math.round(k)));
  const wUse = Math.max(1, Math.min(15, Math.round(w)));
  const minMq = Math.max(0, Math.min(60, Math.round(minMapq)));

  const { refs, warnings: refWarnings } = await parseReferenceSequences(referenceSource, { signal });
  const { reads, warnings: readWarnings } = await parseReadInputs(readSources, { maxReads, signal });
  const warnings = [...refWarnings, ...readWarnings];

  onProgress?.(0.15, `Indexing ${refs.length} reference contig(s)…`);
  const index = buildMinimizerIndex(refs, { k: kUse, w: wUse, circular });

  const alignments = [];
  const bamReads = [];
  const eventsByRef = refs.map(() => []);
  const mappedCountByRef = new Int32Array(refs.length);
  let mappedReads = 0;
  let unmappedReads = 0;
  let sumIdentity = 0;
  let sumMapq = 0;
  let sumReadLen = 0;

  const mapStartMs = performance.now();
  let lastProgressMs = 0;
  let slowWarningEmitted = false;

  for (let i = 0; i < reads.length; i++) {
    signal?.throwIfAborted();
    const now = performance.now();
    if (i === 0 || (now - lastProgressMs) >= 1000) {
      const elapsedMs = now - mapStartMs;
      const eta = formatEtaSuffix(elapsedMs, i, reads.length);
      if (!slowWarningEmitted && i >= 4 && elapsedMs >= 2000) {
        const estTotalSec = ((elapsedMs / 1000) / i) * reads.length;
        if (estTotalSec >= 120) {
          slowWarningEmitted = true;
          warnings.push(
            `Estimated mapping time for ${reads.length.toLocaleString()} reads is ~${Math.ceil(estTotalSec / 60)} min; cancel anytime or subsample long reads for faster turnaround.`,
          );
        }
      }
      const slowNote = slowWarningEmitted ? ' — slow long-read run, Cancel to stop' : '';
      onProgress?.(
        0.2 + (i / Math.max(1, reads.length)) * 0.65,
        `Mapping read ${(i + 1).toLocaleString()} / ${reads.length.toLocaleString()}${eta}${slowNote}…`,
      );
      lastProgressMs = now;
    }
    const read = reads[i];
    sumReadLen += read.seq.length;
    const hit = alignSingleRead(read, index);

    if (!hit || hit.mapq < minMq) {
      unmappedReads += 1;
      alignments.push({
        name: read.name,
        mapped: false,
        refId: -1,
        refName: '*',
        pos: -1,
        end: -1,
        strand: '+',
        flag: 4,
        mapq: 0,
        score: 0,
        identity: 0,
        mismatches: 0,
        insertions: 0,
        deletions: 0,
        cigar: [],
        cigarStr: '*',
        seq: read.seq,
        quals: read.quals,
        readLen: read.seq.length,
      });
      bamReads.push({
        name: read.name,
        refId: -1,
        pos: -1,
        mapq: 0,
        flag: 4,
        cigar: [],
        seq: read.seq,
        quals: read.quals,
      });
      continue;
    }

    const ref = refs[hit.refId];
    const refLen = ref.length;
    const posWrapped = hit.rawStart % refLen;
    const flag = hit.strand === '-' ? 16 : 0;
    const rawRefSpan = cigarRefSpan(hit.cigarOps);

    // Accumulate exact reference coverage blocks (wrapped modulo refLen for circular references)
    let rCursor = hit.rawStart;
    for (const [op, len] of hit.cigarOps) {
      if (op === 0 || op === 7 || op === 8) {
        let rem = len;
        let cur = rCursor;
        while (rem > 0) {
          const modPos = cur % refLen;
          const step = Math.min(rem, refLen - modPos);
          eventsByRef[hit.refId].push([modPos, 1], [modPos + step, -1]);
          cur += step;
          rem -= step;
        }
        rCursor += len;
      } else if (op === 2 || op === 3) {
        rCursor += len;
      }
    }

    mappedReads += 1;
    mappedCountByRef[hit.refId] += 1;
    sumIdentity += hit.identity;
    sumMapq += hit.mapq;

    const split = (posWrapped + rawRefSpan > refLen)
      ? splitCircularAlignment(ref.sequence, posWrapped, hit.seq, hit.cigarOps)
      : null;

    if (split) {
      const saPrimary = `${ref.name},${split.supplementary.pos + 1},${hit.strand},${split.supplementary.cigarStr},${hit.mapq},${split.supplementary.nm};`;
      const saSupp = `${ref.name},${split.primary.pos + 1},${hit.strand},${split.primary.cigarStr},${hit.mapq},${split.primary.nm};`;
      alignments.push({
        name: read.name,
        mapped: true,
        refId: hit.refId,
        refName: ref.name,
        pos: split.primary.pos,
        end: split.primary.end,
        rawStart: hit.rawStart,
        rawEnd: hit.rawEnd,
        wrappedOrigin: true,
        strand: hit.strand,
        flag,
        mapq: hit.mapq,
        score: hit.score,
        nm: split.primary.nm,
        sa: saPrimary,
        identity: hit.identity,
        mismatches: hit.mismatches,
        insertions: hit.insertions,
        deletions: hit.deletions,
        cigar: split.primary.cigar,
        cigarStr: split.primary.cigarStr,
        seq: hit.seq,
        quals: hit.quals,
        readLen: read.seq.length,
      });
      alignments.push({
        name: read.name,
        mapped: true,
        supplementary: true,
        refId: hit.refId,
        refName: ref.name,
        pos: split.supplementary.pos,
        end: split.supplementary.end,
        rawStart: hit.rawStart,
        rawEnd: hit.rawEnd,
        wrappedOrigin: true,
        strand: hit.strand,
        flag: flag | 0x800,
        mapq: hit.mapq,
        score: hit.score,
        nm: split.supplementary.nm,
        sa: saSupp,
        identity: hit.identity,
        mismatches: hit.mismatches,
        insertions: hit.insertions,
        deletions: hit.deletions,
        cigar: split.supplementary.cigar,
        cigarStr: split.supplementary.cigarStr,
        seq: hit.seq,
        quals: hit.quals,
        readLen: read.seq.length,
      });
      bamReads.push({
        name: read.name,
        refId: hit.refId,
        pos: split.primary.pos,
        mapq: hit.mapq,
        flag,
        cigar: split.primary.cigar,
        seq: hit.seq,
        quals: hit.quals,
        nm: split.primary.nm,
        as: hit.score,
        sa: saPrimary,
      });
      bamReads.push({
        name: read.name,
        refId: hit.refId,
        pos: split.supplementary.pos,
        mapq: hit.mapq,
        flag: flag | 0x800,
        cigar: split.supplementary.cigar,
        seq: hit.seq,
        quals: hit.quals,
        nm: split.supplementary.nm,
        as: hit.score,
        sa: saSupp,
      });
    } else {
      const nmVal = hit.mismatches + hit.insertions + hit.deletions;
      alignments.push({
        name: read.name,
        mapped: true,
        refId: hit.refId,
        refName: ref.name,
        pos: posWrapped,
        end: Math.min(refLen, posWrapped + rawRefSpan),
        rawStart: hit.rawStart,
        rawEnd: hit.rawEnd,
        wrappedOrigin: false,
        strand: hit.strand,
        flag,
        mapq: hit.mapq,
        score: hit.score,
        nm: nmVal,
        identity: hit.identity,
        mismatches: hit.mismatches,
        insertions: hit.insertions,
        deletions: hit.deletions,
        cigar: hit.cigarOps,
        cigarStr: hit.cigarStr,
        seq: hit.seq,
        quals: hit.quals,
        readLen: read.seq.length,
      });
      bamReads.push({
        name: read.name,
        refId: hit.refId,
        pos: posWrapped,
        mapq: hit.mapq,
        flag,
        cigar: hit.cigarOps,
        seq: hit.seq,
        quals: hit.quals,
        nm: nmVal,
        as: hit.score,
      });
    }
  }

  // Compute exact per-contig and global depth statistics via sweep-line
  let totalRefBases = 0;
  let totalDepthSum = 0;
  let totalCov1 = 0;
  let totalCov10 = 0;
  const perContig = [];

  for (let rId = 0; rId < refs.length; rId++) {
    const ref = refs[rId];
    const evs = eventsByRef[rId];
    evs.sort((a, b) => a[0] - b[0]);
    let depth = 0;
    let idx = 0;
    while (idx < evs.length && evs[idx][0] <= 0) {
      depth += evs[idx][1];
      idx += 1;
    }
    let cursor = 0;
    let sumD = 0;
    let cov1 = 0;
    let cov10 = 0;
    let maxD = 0;
    const flushSpan = (span, d) => {
      if (span <= 0) return;
      sumD += d * span;
      if (d >= 1) cov1 += span;
      if (d >= 10) cov10 += span;
      if (d > maxD) maxD = d;
    };
    while (idx < evs.length && evs[idx][0] < ref.length) {
      const pos = evs[idx][0];
      if (pos > cursor) {
        flushSpan(pos - cursor, depth);
        cursor = pos;
      }
      while (idx < evs.length && evs[idx][0] === pos) {
        depth += evs[idx][1];
        idx += 1;
      }
    }
    if (cursor < ref.length) flushSpan(ref.length - cursor, depth);

    totalRefBases += ref.length;
    totalDepthSum += sumD;
    totalCov1 += cov1;
    totalCov10 += cov10;
    perContig.push({
      name: ref.name,
      length: ref.length,
      reads: mappedCountByRef[rId],
      meanDepth: ref.length > 0 ? sumD / ref.length : 0,
      maxDepth: maxD,
      breadth1x: ref.length > 0 ? (cov1 / ref.length) * 100 : 0,
      breadth10x: ref.length > 0 ? (cov10 / ref.length) * 100 : 0,
    });
  }

  const primaryIdx = perContig.reduce((bestI, c, idx, arr) => (c.reads > arr[bestI].reads ? idx : bestI), 0);
  const primaryRef = refs[primaryIdx];
  const profile = buildIntegerProfile(eventsByRef[primaryIdx], primaryRef.length);

  onProgress?.(0.9, 'Building coordinate-sorted BAM + BAI…');
  const pgLine = `@PG\tID:read-mapper\tPN:SciGet Read Mapper\tVN:${corePkg.version}`;
  const { bamBytes, baiBytes } = buildBamAndBaiBytes(
    refs.map((r) => ({ name: r.name, length: r.length })),
    bamReads,
    { pgLine },
  );
  const samText = serializeSam(refs, alignments, { programVersion: corePkg.version });

  return {
    refs: refs.map((r) => ({ id: r.id, name: r.name, length: r.length, circular: r.circular })),
    totalReads: reads.length,
    mappedReads,
    unmappedReads,
    mappingRatePct: reads.length > 0 ? (mappedReads / reads.length) * 100 : 0,
    meanReadLength: reads.length > 0 ? sumReadLen / reads.length : 0,
    meanIdentity: mappedReads > 0 ? (sumIdentity / mappedReads) * 100 : 0,
    meanMapq: mappedReads > 0 ? sumMapq / mappedReads : 0,
    meanDepth: totalRefBases > 0 ? totalDepthSum / totalRefBases : 0,
    breadth1x: totalRefBases > 0 ? (totalCov1 / totalRefBases) * 100 : 0,
    breadth10x: totalRefBases > 0 ? (totalCov10 / totalRefBases) * 100 : 0,
    perContig,
    profileContig: primaryRef.name,
    profileLength: primaryRef.length,
    profile,
    alignments: alignments.map(({ quals: _q, seq: _s, ...meta }) => meta),
    bamBytes,
    baiBytes,
    samText,
    warnings,
  };
}

/**
 * Verify a circular (or linear) reference plasmid against sequencing reads (FASTQ, FASTA, or Sanger `.ab1`).
 * Performs circular-aware mapping, exact per-base pileup consensus calling, SNP/indel discrepancy calling,
 * low-coverage dropout detection, and GenBank feature impact annotation.
 */
export async function verifyPlasmidReads(referenceSource, readSources, {
  circular = 'auto',
  minDepth = 3,
  minAltFraction = 0.25,
  minBaseQual = 15,
  trimSanger = true,
  signal,
  onProgress,
} = {}) {
  const { refs, warnings: refWarnings } = await parseReferenceSequences(referenceSource, { maxTotalBases: 500_000, signal });
  const ref = refs[0];
  const isCircular = circular === true ? true : circular === false ? false : Boolean(ref.circular);
  const { reads, warnings: readWarnings } = await parseReadInputs(readSources, { maxReads: 20_000, trimSanger, signal });
  const warnings = [...refWarnings, ...readWarnings];
  if (refs.length > 1) {
    warnings.push(`Reference contains ${refs.length} contigs; verifying primary plasmid "${ref.name}" (${ref.length.toLocaleString()} bp).`);
  }

  const L = ref.length;
  const refSeq = ref.sequence;
  onProgress?.(0.15, `Indexing plasmid ${ref.name} (${L.toLocaleString()} bp, ${isCircular ? 'circular' : 'linear'})…`);
  const index = buildMinimizerIndex([ref], { k: 11, w: 3, circular: isCircular });

  // Per-position pileup arrays: counts for A, C, G, T and quality-filtered depth
  const baseCounts = [
    new Int32Array(L), // A
    new Int32Array(L), // C
    new Int32Array(L), // G
    new Int32Array(L), // T
  ];
  const depthArr = new Int32Array(L);
  const insSpanDepth = new Int32Array(L);
  // Complete allele-level indel tracking (never merges distinct short read deletions into phantom events)
  // Long indels (>= 8 bp) are pooled by locus and similar length so noisy long-read copies are not fragmented
  const POOL_MIN_INDEL_LEN = 8;
  const MIN_STRUCTURAL_CLIP = 25;
  // Only reads ending within 35% of a breakpoint soft-clip, so breakpoint clip fraction is lower than total variant allele share.
  const MIN_STRUCTURAL_CLIP_FRACTION = 0.12;
  const indexedSeqLen = index.indexedSeqs[0].seq.length;
  const deletionsByKey = new Map(); // `${start}:${len}` -> { start, len, count }
  const insertionsByPos = new Map(); // anchorPos -> Map(insSeq -> count)
  const longDeletions = []; // { readIdx, start, len }
  const longInsertions = []; // { readIdx, anchorPos, seq, len }
  const softClips = []; // { readIdx, pos, side, clipLen, clipOut, fullPlasmidCut }
  const anchorSvEvents = []; // { readIdx, kind, pos, size }
  const cleanSpans = []; // { start, end, readLen }

  const circularDist = (a, b) => {
    const d = Math.abs(a - b);
    return isCircular ? Math.min(d, L - d) : d;
  };

  let mappedReads = 0;
  let unmappedReads = 0;
  let originSpanningReads = 0;
  let sumIdentity = 0;
  const verifyStartMs = performance.now();
  let lastProgressMs = 0;
  let slowWarningEmitted = false;

  for (let i = 0; i < reads.length; i++) {
    signal?.throwIfAborted();
    const now = performance.now();
    if (i === 0 || (now - lastProgressMs) >= 1000) {
      const elapsedMs = now - verifyStartMs;
      const eta = formatEtaSuffix(elapsedMs, i, reads.length);
      if (!slowWarningEmitted && i >= 4 && elapsedMs >= 2000) {
        const estTotalSec = ((elapsedMs / 1000) / i) * reads.length;
        if (estTotalSec >= 120) {
          slowWarningEmitted = true;
          warnings.push(
            `Estimated verification time for ${reads.length.toLocaleString()} reads is ~${Math.ceil(estTotalSec / 60)} min; cancel anytime or subsample long reads for faster turnaround.`,
          );
        }
      }
      const slowNote = slowWarningEmitted ? ' — slow long-read run, Cancel to stop' : '';
      onProgress?.(
        0.2 + (i / Math.max(1, reads.length)) * 0.65,
        `Verifying read ${(i + 1).toLocaleString()} / ${reads.length.toLocaleString()}${eta}${slowNote}…`,
      );
      lastProgressMs = now;
    }
    const read = reads[i];
    let readHasAnchorSv = false;
    const hit = alignSingleRead(read, index, {
      minSeedMatches: 2,
      bandWidth: 48,
      needMapq: false,
      onAnchorSvs: (svs) => {
        readHasAnchorSv = true;
        for (const sv of svs) {
          anchorSvEvents.push({ readIdx: i, kind: sv.kind, pos: sv.pos, size: sv.size });
        }
      },
    });
    if (!hit) {
      unmappedReads += 1;
      continue;
    }
    mappedReads += 1;
    sumIdentity += hit.identity;
    if (isCircular && hit.rawStart < L && hit.rawEnd > L) originSpanningReads += 1;
    if (!readHasAnchorSv) {
      cleanSpans.push({ start: hit.rawStart, end: hit.rawEnd, readLen: read.seq.length });
    }

    const alignedRefSpan = hit.rawEnd - hit.rawStart;
    const fullPlasmidCut = isCircular
      && alignedRefSpan >= L - 30
      && circularDist(((hit.rawStart % L) + L) % L, (((hit.rawEnd - 1) % L) + L) % L) <= 15;

    // Walk exact CIGAR onto circular/linear pileup with strict quality filtering on bases & indels
    let rPos = hit.rawStart;
    let qPos = 0;
    const hasQuals = hit.quals !== null;
    const nOps = hit.cigarOps.length;
    for (let opIdx = 0; opIdx < nOps; opIdx++) {
      const [op, len] = hit.cigarOps[opIdx];
      if (op === 4) {
        if (len >= MIN_STRUCTURAL_CLIP) {
          const isLead = opIdx === 0;
          const isTrail = opIdx === nOps - 1;
          if (isLead || isTrail) {
            const rawEdge = isLead ? rPos : rPos - 1;
            const edgePos = isCircular ? (((rawEdge % L) + L) % L) : Math.max(0, Math.min(L - 1, rawEdge));
            const nearBoundary = edgePos < 10
              || edgePos >= L - 10
              || rawEdge < 10
              || rawEdge >= indexedSeqLen - 10;
            if (!nearBoundary) {
              const side = isLead ? 'left' : 'right';
              softClips.push({
                readIdx: i,
                pos: edgePos,
                side,
                clipLen: len,
                clipOut: extractClipOut(hit.seq, qPos, len, side, 20),
                fullPlasmidCut,
              });
            }
          }
        }
        qPos += len;
      } else if (op === 0 || op === 7 || op === 8) {
        for (let t = 0; t < len; t++) {
          const refCoord = rPos + t;
          const p = isCircular ? (refCoord % L) : refCoord;
          if (p < 0 || p >= L) continue;
          const q = hasQuals ? hit.quals[qPos + t] : minBaseQual;
          if (q < minBaseQual) continue;
          const b = BASE_TO_2BIT[hit.seq.charCodeAt(qPos + t)];
          if (b >= 0) {
            baseCounts[b][p] += 1;
            depthArr[p] += 1;
            // Only reads continuing past p across junction (p -> p+1) can observe an insertion anchored at p
            if (refCoord < hit.rawEnd - 1) {
              insSpanDepth[p] += 1;
            }
          }
        }
        rPos += len;
        qPos += len;
      } else if (op === 2) {
        // Require quality-passing flanking bases around deletion when base qualities exist
        let delQualOk = true;
        if (hasQuals) {
          if (len >= POOL_MIN_INDEL_LEN) {
            // For long deletions, average up to 3 flanking bases on each side so a single low-Q base doesn't hide a structural deletion
            let lSum = 0;
            let lCnt = 0;
            for (let k = Math.max(0, qPos - 3); k < qPos; k++) {
              lSum += hit.quals[k];
              lCnt += 1;
            }
            let rSum = 0;
            let rCnt = 0;
            for (let k = qPos; k < Math.min(hit.quals.length, qPos + 3); k++) {
              rSum += hit.quals[k];
              rCnt += 1;
            }
            if ((lCnt > 0 && lSum / lCnt < minBaseQual) || (rCnt > 0 && rSum / rCnt < minBaseQual)) {
              delQualOk = false;
            }
          } else {
            const qLeft = qPos > 0 ? hit.quals[qPos - 1] : null;
            const qRight = qPos < hit.quals.length ? hit.quals[qPos] : null;
            if ((qLeft !== null && qLeft < minBaseQual) || (qRight !== null && qRight < minBaseQual)) {
              delQualOk = false;
            }
          }
        }
        if (delQualOk) {
          const delStart = isCircular ? (((rPos % L) + L) % L) : rPos;
          const delLen = Math.min(len, isCircular ? L : Math.max(0, L - delStart));
          if (delStart >= 0 && delStart < L && delLen > 0) {
            if (delLen >= POOL_MIN_INDEL_LEN) {
              longDeletions.push({ readIdx: i, start: delStart, len: delLen });
            } else {
              const key = `${delStart}:${delLen}`;
              const cur = deletionsByKey.get(key);
              if (cur) cur.count += 1;
              else deletionsByKey.set(key, { start: delStart, len: delLen, count: 1 });
            }
            for (let t = 0; t < delLen; t++) {
              const p = isCircular ? ((delStart + t) % L) : (delStart + t);
              if (p >= 0 && p < L) depthArr[p] += 1;
            }
          }
        }
        rPos += len;
      } else if (op === 1) {
        // Require mean inserted base quality >= minBaseQual (and anchor base quality for short insertions)
        let insQualOk = true;
        if (hasQuals) {
          let sumQ = 0;
          for (let t = 0; t < len; t++) sumQ += hit.quals[qPos + t];
          const meanInsQ = sumQ / Math.max(1, len);
          const anchorQ = qPos > 0 ? hit.quals[qPos - 1] : meanInsQ;
          if (meanInsQ < minBaseQual || (len < POOL_MIN_INDEL_LEN && anchorQ < minBaseQual)) insQualOk = false;
        }
        if (insQualOk) {
          const anchorPos = isCircular ? (((rPos - 1) % L) + L) % L : Math.max(0, Math.min(L - 1, rPos - 1));
          const insSeq = hit.seq.slice(qPos, qPos + len);
          if (insSeq.length > 0 && /^[ACGTN]+$/.test(insSeq)) {
            if (len >= POOL_MIN_INDEL_LEN) {
              longInsertions.push({ readIdx: i, anchorPos, seq: insSeq, len });
            } else {
              let imap = insertionsByPos.get(anchorPos);
              if (!imap) {
                imap = new Map();
                insertionsByPos.set(anchorPos, imap);
              }
              imap.set(insSeq, (imap.get(insSeq) || 0) + 1);
            }
            // Guarantee anchorPos was counted in insSpanDepth if insertion was preceded by non-M or sat at end
            const prevRefCoord = rPos - 1;
            const alreadySpanCounted = qPos > 0 && prevRefCoord < hit.rawEnd - 1 && (!hasQuals || hit.quals[qPos - 1] >= minBaseQual);
            if (!alreadySpanCounted) {
              insSpanDepth[anchorPos] += 1;
            }
          }
        }
        qPos += len;
      }
    }
  }

  // Normalize GenBank features preserving all compound & origin-spanning segments
  const normalizedFeatures = (ref.features || []).map((f) => {
    const segments = normalizeFeatureSegments(f, L);
    return {
      name: f.label || f.name || f.type || 'feature',
      type: f.type || 'misc_feature',
      start: segments.length ? segments[0].start : Math.max(0, (f.start ?? 1) - 1),
      end: segments.length ? segments[segments.length - 1].end : Math.min(L, f.end ?? L),
      segments,
      strand: f.strand === -1 ? '-' : '+',
    };
  });

  const featuresForSpan = (start0, end0) => {
    const names = [];
    for (const f of normalizedFeatures) {
      const overlaps = f.segments.some((seg) => seg.end > start0 && seg.start < end0);
      if (overlaps) names.push(f.name);
    }
    return [...new Set(names)];
  };

  // Helper: minimum alt count needed to report a discrepancy at given depth & allele fraction
  const passesMinAltCount = (altCount, altFraction) => {
    const required = (minDepth <= 1 || altFraction >= 0.5) ? 1 : 2;
    return altCount >= required;
  };

  // Call consensus (majority > 50% only) and discrepancies (minDepth + minAltFraction)
  const LETTERS = ['A', 'C', 'G', 'T'];
  const consensusChars = new Array(L);
  const variants = [];
  const dropoutRegions = [];

  let coveredMinDepth = 0;
  let covered1x = 0;
  let sumDepth = 0;
  let maxDepth = 0;
  let dropStart = -1;

  for (let p = 0; p < L; p++) {
    const d = depthArr[p];
    sumDepth += d;
    if (d > maxDepth) maxDepth = d;
    if (d >= 1) covered1x += 1;

    if (d < minDepth) {
      if (dropStart < 0) dropStart = p;
      consensusChars[p] = 'N';
      continue;
    }
    if (dropStart >= 0) {
      dropoutRegions.push({
        start: dropStart,
        end: p,
        length: p - dropStart,
        features: featuresForSpan(dropStart, p),
      });
      dropStart = -1;
    }
    coveredMinDepth += 1;

    // Strict majority (>50% of depth) required to replace reference base in consensus
    const refBase = refSeq[p];
    const refIdx = BASE_TO_2BIT[refBase.charCodeAt(0)];
    let bestIdx = refIdx >= 0 ? refIdx : 0;
    let bestCount = refIdx >= 0 ? baseCounts[refIdx][p] : -1;
    let bestAltIdx = -1;
    let bestAltCount = 0;
    for (let b = 0; b < 4; b++) {
      const cnt = baseCounts[b][p];
      if (cnt > bestCount) {
        bestCount = cnt;
        bestIdx = b;
      }
      if (LETTERS[b] !== refBase && cnt > bestAltCount) {
        bestAltCount = cnt;
        bestAltIdx = b;
      }
    }
    consensusChars[p] = (bestCount > 0 && bestCount * 2 > d) ? LETTERS[bestIdx] : refBase;

    if (bestAltIdx >= 0) {
      const altFrac = bestAltCount / d;
      if (altFrac >= minAltFraction && passesMinAltCount(bestAltCount, altFrac)) {
        variants.push({
          pos: p + 1,
          start: p,
          end: p + 1,
          type: 'SNP',
          ref: refBase,
          alt: LETTERS[bestAltIdx],
          lengthDelta: 0,
          depth: d,
          altCount: bestAltCount,
          altFraction: altFrac,
          features: featuresForSpan(p, p + 1),
        });
      }
    }
  }

  if (dropStart >= 0) {
    dropoutRegions.push({
      start: dropStart,
      end: L,
      length: L - dropStart,
      features: featuresForSpan(dropStart, L),
    });
  }

  // Pool long deletions (>= 8 bp) by locus (±15 bp), seeding length sub-clusters by modal length first
  const pooledDelAlleles = [];
  if (longDeletions.length > 0) {
    longDeletions.sort((a, b) => a.start - b.start);
    const delLocusGroups = [];
    for (const d of longDeletions) {
      let target = null;
      for (const lg of delLocusGroups) {
        if (circularDist(d.start, lg.centerStart) <= 15) {
          target = lg;
          break;
        }
      }
      if (target) target.items.push(d);
      else delLocusGroups.push({ centerStart: d.start, items: [d] });
    }
    const delClusters = [];
    for (const lg of delLocusGroups) {
      const lenFreq = new Map();
      for (const d of lg.items) {
        lenFreq.set(d.len, (lenFreq.get(d.len) || 0) + 1);
      }
      lg.items.sort((a, b) => (lenFreq.get(b.len) - lenFreq.get(a.len)) || (b.len - a.len));
      for (const d of lg.items) {
        let target = null;
        let bestDiff = Infinity;
        for (const cl of delClusters) {
          if (cl.locusGroup !== lg) continue;
          const lenTol = Math.max(5, Math.round(cl.centerLen * 0.25));
          const diff = Math.abs(d.len - cl.centerLen);
          if (diff <= lenTol && diff < bestDiff && deletionsCanPool(refSeq, L, isCircular, d.start, d.len, cl.centerStart, cl.centerLen)) {
            bestDiff = diff;
            target = cl;
          }
        }
        if (target) target.items.push(d);
        else delClusters.push({ locusGroup: lg, centerStart: d.start, centerLen: d.len, items: [d] });
      }
    }
    for (const cl of delClusters) {
      const byRead = new Map();
      for (const item of cl.items) {
        if (!byRead.has(item.readIdx)) byRead.set(item.readIdx, item);
      }
      const uniqueItems = [...byRead.values()];
      const startFreq = new Map();
      const lens = [];
      for (const item of uniqueItems) {
        startFreq.set(item.start, (startFreq.get(item.start) || 0) + 1);
        lens.push(item.len);
      }
      let modalStart = uniqueItems[0].start;
      let modalStartCnt = 0;
      for (const [st, cnt] of startFreq.entries()) {
        if (cnt > modalStartCnt) {
          modalStartCnt = cnt;
          modalStart = st;
        }
      }
      lens.sort((a, b) => a - b);
      const medLen = lens[Math.floor(lens.length / 2)];
      pooledDelAlleles.push({ start: modalStart, len: medLen, count: uniqueItems.length });
    }
  }

  // Evaluate complete deletion alleles (supports circular origin-spanning deletions; consensus >50% decoupled from reporting)
  const sortedDelAlleles = [...deletionsByKey.values(), ...pooledDelAlleles].sort((a, b) => (a.start - b.start) || (b.count - a.count));
  const consensusDeletedPos = new Uint8Array(L);
  const pushLinearDelVariant = (segStart, segEnd, avgDepth, altCount, altFrac) => {
    const segLen = segEnd - segStart;
    if (segLen <= 0) return;
    const anchorIdx = segStart > 0 ? segStart - 1 : 0;
    const anchorBase = refSeq[anchorIdx];
    const vcfPos1 = anchorIdx + 1;
    const vcfRef = segStart > 0 ? refSeq.slice(anchorIdx, segEnd) : refSeq.slice(segStart, Math.min(L, segEnd + 1));
    const vcfAlt = segStart > 0 ? anchorBase : refSeq[Math.min(L - 1, segEnd)];
    variants.push({
      pos: vcfPos1,
      start: segStart,
      end: segEnd,
      type: 'DEL',
      ref: vcfRef,
      alt: vcfAlt,
      lengthDelta: -segLen,
      depth: avgDepth,
      altCount,
      altFraction: altFrac,
      features: featuresForSpan(segStart, segEnd),
    });
  };
  for (const del of sortedDelAlleles) {
    const delStart = del.start;
    const rawLen = isCircular ? Math.min(del.len, L) : Math.min(del.len, L - delStart);
    if (rawLen <= 0) continue;
    let minSpanDepth = Infinity;
    let sumSpanDepth = 0;
    for (let t = 0; t < rawLen; t++) {
      const k = isCircular ? ((delStart + t) % L) : (delStart + t);
      if (depthArr[k] < minSpanDepth) minSpanDepth = depthArr[k];
      sumSpanDepth += depthArr[k];
    }
    if (minSpanDepth < minDepth) continue;
    const avgDepth = Math.max(del.count, Math.round(sumSpanDepth / rawLen));
    const altFrac = Math.min(1, del.count / Math.max(1, sumSpanDepth / rawLen));

    // Apply deletion to consensus whenever it is the strict majority (>50%), independent of minAltFraction
    if (altFrac > 0.5) {
      let canApply = true;
      for (let t = 0; t < rawLen; t++) {
        const k = isCircular ? ((delStart + t) % L) : (delStart + t);
        if (consensusDeletedPos[k]) { canApply = false; break; }
      }
      if (canApply) {
        for (let t = 0; t < rawLen; t++) {
          const k = isCircular ? ((delStart + t) % L) : (delStart + t);
          consensusChars[k] = '';
          consensusDeletedPos[k] = 1;
        }
      }
    }

    if (altFrac >= minAltFraction && passesMinAltCount(del.count, altFrac)) {
      if (isCircular && delStart + rawLen > L) {
        // Emit spec-compliant linear VCF segments on both sides of the circular origin
        pushLinearDelVariant(delStart, L, avgDepth, del.count, altFrac);
        pushLinearDelVariant(0, (delStart + rawLen) - L, avgDepth, del.count, altFrac);
      } else {
        pushLinearDelVariant(delStart, delStart + rawLen, avgDepth, del.count, altFrac);
      }
    }
  }

  // Evaluate complete short insertion alleles (quality-filtered, junction-spanning denominator; consensus >50% decoupled from reporting)
  const appliedInsertionAnchors = new Set();
  for (const [anchorPos, imap] of insertionsByPos.entries()) {
    const refBase = refSeq[anchorPos];
    const sortedIns = [...imap.entries()].sort((a, b) => b[1] - a[1]);
    for (const [insSeq, cnt] of sortedIns) {
      const denom = Math.max(insSpanDepth[anchorPos], cnt);
      if (denom < minDepth) continue;
      const altFrac = Math.min(1, cnt / denom);

      // Apply insertion to consensus whenever it is the strict majority (>50%), independent of minAltFraction
      if (!appliedInsertionAnchors.has(anchorPos) && altFrac > 0.5 && consensusChars[anchorPos] !== '') {
        consensusChars[anchorPos] = `${consensusChars[anchorPos]}${insSeq}`;
        appliedInsertionAnchors.add(anchorPos);
      }

      if (altFrac >= minAltFraction && passesMinAltCount(cnt, altFrac)) {
        variants.push({
          pos: anchorPos + 1,
          start: anchorPos,
          end: anchorPos + 1,
          type: 'INS',
          ref: refBase,
          alt: `${refBase}${insSeq}`,
          lengthDelta: insSeq.length,
          depth: denom,
          altCount: cnt,
          altFraction: altFrac,
          features: featuresForSpan(anchorPos, anchorPos + 1),
        });
      }
    }
  }

  const structuralAlerts = [];

  // Pool long insertions (>= 8 bp) by anchor locus (±15 bp), preserving independently supported exact haplotypes before assigning noisy reads
  if (longInsertions.length > 0) {
    longInsertions.sort((a, b) => a.anchorPos - b.anchorPos);
    const insClusters = [];
    for (const ins of longInsertions) {
      let target = null;
      for (const cl of insClusters) {
        if (circularDist(ins.anchorPos, cl.centerPos) <= 15) {
          target = cl;
          break;
        }
      }
      if (target) {
        target.items.push(ins);
      } else {
        insClusters.push({ centerPos: ins.anchorPos, items: [ins] });
      }
    }
    for (const cl of insClusters) {
      signal?.throwIfAborted();
      // Keep the longest insertion per read at this locus so a fragmented sub-indel does not shadow the full allele
      const byRead = new Map();
      for (const item of cl.items) {
        const prev = byRead.get(item.readIdx);
        if (!prev || item.len > prev.len) byRead.set(item.readIdx, item);
      }
      const locusItems = [...byRead.values()];

      // 1) Group exact reference-normalized haplotypes first so closely related supported alleles never merge
      const exactGroups = [];
      for (const item of locusItems) {
        let matched = null;
        for (const eg of exactGroups) {
          if (
            item.len === eg.seedSeq.length
            && insertionHaplotypeDistance(refSeq, L, isCircular, item.anchorPos, item.seq, eg.seedAnchor, eg.seedSeq, 0) === 0
          ) {
            matched = eg;
            break;
          }
        }
        if (matched) matched.items.push(item);
        else exactGroups.push({ seedAnchor: item.anchorPos, seedSeq: item.seq, items: [item] });
      }

      const locusPosFreq = new Map();
      for (const item of locusItems) {
        locusPosFreq.set(item.anchorPos, (locusPosFreq.get(item.anchorPos) || 0) + 1);
      }
      let locusModalAnchor = locusItems[0].anchorPos;
      let locusModalCnt = 0;
      for (const [ap, cnt] of locusPosFreq.entries()) {
        if (cnt > locusModalCnt) {
          locusModalCnt = cnt;
          locusModalAnchor = ap;
        }
      }
      const locusSpanDepth = Math.max(insSpanDepth[locusModalAnchor], locusItems.length);
      const exactSeedMinCount = 2;
      const exactSeedMinFrac = minAltFraction * 0.5;

      exactGroups.sort((a, b) => (
        (b.items.length - a.items.length)
        || (b.seedSeq.length - a.seedSeq.length)
        || a.seedSeq.localeCompare(b.seedSeq)
      ));

      const seqGroups = [];
      const remainingItems = [];
      for (const eg of exactGroups) {
        if (eg.items.length >= exactSeedMinCount && (eg.items.length / locusSpanDepth) >= exactSeedMinFrac) {
          // Collapse homopolymer-slippage copies into an already-accepted exact seed rather than splitting one allele
          let homoTarget = null;
          for (const grp of seqGroups) {
            if (insertionHomopolymerEqual(refSeq, L, isCircular, eg.seedAnchor, eg.seedSeq, grp.seedAnchor, grp.seedSeq)) {
              homoTarget = grp;
              break;
            }
          }
          if (homoTarget) {
            for (const it of eg.items) homoTarget.items.push(it);
            homoTarget.mergedHomopolymer = true;
          } else {
            seqGroups.push({
              seedAnchor: eg.seedAnchor,
              seedSeq: eg.seedSeq,
              topExactCount: eg.items.length,
              mergedHomopolymer: false,
              items: [...eg.items],
            });
          }
        } else {
          for (const it of eg.items) remainingItems.push(it);
        }
      }

      const remLenFreq = new Map();
      for (const item of remainingItems) {
        remLenFreq.set(item.len, (remLenFreq.get(item.len) || 0) + 1);
      }
      remainingItems.sort((a, b) => (
        (remLenFreq.get(b.len) - remLenFreq.get(a.len))
        || (b.len - a.len)
        || a.seq.localeCompare(b.seq)
      ));

      for (const item of remainingItems) {
        let bestGroup = null;
        let bestDist = Infinity;
        for (const grp of seqGroups) {
          const maxLen = Math.max(item.len, grp.seedSeq.length);
          const maxDist = Math.max(2, Math.floor(maxLen * 0.30));
          const dist = insertionHaplotypeDistance(
            refSeq,
            L,
            isCircular,
            item.anchorPos,
            item.seq,
            grp.seedAnchor,
            grp.seedSeq,
            maxDist,
          );
          if (dist <= maxDist && dist < bestDist) {
            bestDist = dist;
            bestGroup = grp;
          }
        }
        if (bestGroup) {
          bestGroup.items.push(item);
        } else {
          seqGroups.push({ seedAnchor: item.anchorPos, seedSeq: item.seq, items: [item] });
        }
      }

      seqGroups.sort((a, b) => b.items.length - a.items.length);
      let reportedAnyGroup = false;

      for (const grp of seqGroups) {
        const uniqueItems = grp.items;
        const posFreq = new Map();
        const lens = [];
        for (const item of uniqueItems) {
          posFreq.set(item.anchorPos, (posFreq.get(item.anchorPos) || 0) + 1);
          lens.push(item.len);
        }
        let modalAnchor = uniqueItems[0].anchorPos;
        let modalAnchorCnt = 0;
        for (const [ap, cnt] of posFreq.entries()) {
          if (cnt > modalAnchorCnt) {
            modalAnchorCnt = cnt;
            modalAnchor = ap;
          }
        }
        let repSeq;
        if (grp.mergedHomopolymer && grp.topExactCount >= 2) {
          modalAnchor = grp.seedAnchor;
          repSeq = grp.seedSeq;
        } else {
          lens.sort((a, b) => a - b);
          const medianLen = lens[Math.floor(lens.length / 2)];
          const grpLenFreq = new Map();
          for (const l of lens) {
            grpLenFreq.set(l, (grpLenFreq.get(l) || 0) + 1);
          }
          let modalLen = medianLen;
          let modalLenCnt = 0;
          for (const [l, cnt] of grpLenFreq.entries()) {
            if (cnt > modalLenCnt || (cnt === modalLenCnt && Math.abs(l - medianLen) < Math.abs(modalLen - medianLen))) {
              modalLenCnt = cnt;
              modalLen = l;
            }
          }
          const repLen = modalLenCnt >= 2 ? modalLen : medianLen;
          const exactMed = uniqueItems.filter((item) => item.len === repLen);
          if (exactMed.length >= 2) {
            // Normalize shifted anchors into modalAnchor's frame before column-wise majority consensus
            const alignedSeqs = exactMed.map((item) => shiftInsertionToAnchor(
              refSeq,
              L,
              isCircular,
              item.anchorPos,
              item.seq,
              modalAnchor,
            ));
            const chars = new Array(repLen);
            for (let k = 0; k < repLen; k++) {
              const counts = [0, 0, 0, 0];
              for (const seq of alignedSeqs) {
                const b = BASE_TO_2BIT[seq.charCodeAt(k)];
                if (b >= 0) counts[b] += 1;
              }
              let bestB = 0;
              for (let b = 1; b < 4; b++) {
                if (counts[b] > counts[bestB]) bestB = b;
              }
              chars[k] = counts[bestB] > 0 ? LETTERS[bestB] : alignedSeqs[0][k];
            }
            repSeq = chars.join('');
          } else if (exactMed.length === 1) {
            repSeq = shiftInsertionToAnchor(refSeq, L, isCircular, exactMed[0].anchorPos, exactMed[0].seq, modalAnchor);
          } else {
            let bestItem = uniqueItems[0];
            let bestDiff = Math.abs(bestItem.len - repLen);
            for (const item of uniqueItems) {
              const diff = Math.abs(item.len - repLen);
              if (diff < bestDiff) {
                bestDiff = diff;
                bestItem = item;
              }
            }
            repSeq = shiftInsertionToAnchor(refSeq, L, isCircular, bestItem.anchorPos, bestItem.seq, modalAnchor);
          }
        }

        const cnt = uniqueItems.length;
        const denom = Math.max(insSpanDepth[modalAnchor], cnt);
        if (denom < minDepth) continue;
        const altFrac = Math.min(1, cnt / denom);
        const refBase = refSeq[modalAnchor];

        if (!appliedInsertionAnchors.has(modalAnchor) && altFrac > 0.5 && consensusChars[modalAnchor] !== '') {
          consensusChars[modalAnchor] = `${consensusChars[modalAnchor]}${repSeq}`;
          appliedInsertionAnchors.add(modalAnchor);
        }

        if (altFrac >= minAltFraction && passesMinAltCount(cnt, altFrac)) {
          reportedAnyGroup = true;
          variants.push({
            pos: modalAnchor + 1,
            start: modalAnchor,
            end: modalAnchor + 1,
            type: 'INS',
            ref: refBase,
            alt: `${refBase}${repSeq}`,
            lengthDelta: repSeq.length,
            depth: denom,
            altCount: cnt,
            altFraction: altFrac,
            features: featuresForSpan(modalAnchor, modalAnchor + 1),
          });
        }
      }

      // If multiple sub-threshold alleles at this locus collectively exceed minAltFraction, alert without altering consensus
      if (!reportedAnyGroup && locusSpanDepth >= minDepth) {
        const totalCnt = locusItems.length;
        const totalFrac = Math.min(1, totalCnt / locusSpanDepth);
        if (totalFrac >= minAltFraction && passesMinAltCount(totalCnt, totalFrac)) {
          const allLens = locusItems.map((it) => it.len).sort((a, b) => a - b);
          const medInsLen = allLens[Math.floor(allLens.length / 2)];
          structuralAlerts.push({
            pos: locusModalAnchor + 1,
            start: locusModalAnchor,
            side: 'ins',
            kind: 'MIXED_INS',
            clipCount: totalCnt,
            depth: locusSpanDepth,
            clipFraction: totalFrac,
            medianClipLength: medInsLen,
            estimatedSize: medInsLen,
            features: featuresForSpan(locusModalAnchor, Math.min(L, locusModalAnchor + 1)),
          });
          warnings.push(
            `Insertions of different sequence at ${ref.name}:${locusModalAnchor + 1} in ${totalCnt}/${locusSpanDepth} reads (${(totalFrac * 100).toFixed(0)}%, no single allele ≥ ${(minAltFraction * 100).toFixed(0)}%).`,
          );
        }
      }
    }
  }

  // Pool anchor-diagonal split SV signals (large insertions/deletions exceeding the DP band)
  const countCleanSpanning = (pos, minReadLen) => {
    const margin = 40;
    let count = 0;
    for (let idx = 0; idx < cleanSpans.length; idx++) {
      const sp = cleanSpans[idx];
      if (sp.readLen < minReadLen) continue;
      if (sp.start + margin <= pos && sp.end - margin >= pos) {
        count += 1;
      } else if (isCircular && sp.start + margin <= pos + L && sp.end - margin >= pos + L) {
        count += 1;
      }
    }
    return count;
  };

  if (anchorSvEvents.length > 0) {
    for (const kind of ['INS', 'DEL']) {
      const kindEvents = anchorSvEvents
        .filter((e) => e.kind === kind)
        .sort((a, b) => (a.pos - b.pos) || (a.size - b.size));
      const svClusters = [];
      for (const ev of kindEvents) {
        let target = null;
        for (const cl of svClusters) {
          const sizeTol = Math.max(25, Math.round(cl.centerSize * 0.30));
          if (circularDist(ev.pos, cl.centerPos) <= 35 && Math.abs(ev.size - cl.centerSize) <= sizeTol) {
            target = cl;
            break;
          }
        }
        if (target) {
          target.items.push(ev);
        } else {
          svClusters.push({ centerPos: ev.pos, centerSize: ev.size, items: [ev] });
        }
      }
      for (const cl of svClusters) {
        const byRead = new Map();
        for (const item of cl.items) {
          if (!byRead.has(item.readIdx)) byRead.set(item.readIdx, item);
        }
        const uniqueItems = [...byRead.values()];
        const supportCount = uniqueItems.length;
        if (supportCount < Math.max(minDepth, 3)) continue;

        const sizes = uniqueItems.map((it) => it.size).sort((a, b) => a - b);
        const medSize = sizes[Math.floor(sizes.length / 2)];
        const posFreq = new Map();
        for (const item of uniqueItems) {
          posFreq.set(item.pos, (posFreq.get(item.pos) || 0) + 1);
        }
        let modalPos = uniqueItems[0].pos;
        let modalCnt = 0;
        for (const [p, cnt] of posFreq.entries()) {
          if (cnt > modalCnt) {
            modalCnt = cnt;
            modalPos = p;
          }
        }

        const minSpanReadLen = kind === 'INS' ? medSize + 80 : 100;
        const refSpan = countCleanSpanning(modalPos, minSpanReadLen);
        const denom = Math.max(supportCount, refSpan + supportCount);
        const supportFraction = supportCount / denom;
        if (denom < minDepth || supportFraction < minAltFraction) continue;

        const explainedByIndel = variants.some(
          (v) => v.type === kind
            && circularDist(v.start, modalPos) <= 40
            && Math.abs(Math.abs(v.lengthDelta) - medSize) <= Math.max(25, medSize * 0.4),
        );
        if (explainedByIndel) continue;

        structuralAlerts.push({
          pos: modalPos + 1,
          start: modalPos,
          side: kind === 'INS' ? 'ins' : 'del',
          kind: kind === 'INS' ? 'ANCHOR_INS' : 'ANCHOR_DEL',
          clipCount: supportCount,
          depth: denom,
          clipFraction: supportFraction,
          medianClipLength: medSize,
          estimatedSize: medSize,
          features: featuresForSpan(modalPos, Math.min(L, modalPos + 1)),
        });
        warnings.push(
          `Structural discrepancy (${kind === 'INS' ? 'insertion' : 'deletion'} ~${medSize} bp) at ${ref.name}:${modalPos + 1} (${supportCount}/${denom} spanning reads, ${(supportFraction * 100).toFixed(0)}%).`,
        );
      }
    }
  }

  // Detect localized soft-clip breakpoint pile-ups (requiring excess over background, clip-sequence agreement, and global adapter exclusion)
  if (softClips.length > 0) {
    for (const side of ['left', 'right']) {
      const sideClips = softClips.filter((c) => c.side === side).sort((a, b) => a.pos - b.pos);
      const totalSideReads = new Set(sideClips.map((c) => c.readIdx)).size;
      const clipClusters = [];
      for (const sc of sideClips) {
        let target = null;
        for (const cl of clipClusters) {
          if (circularDist(sc.pos, cl.centerPos) <= 3) {
            target = cl;
            break;
          }
        }
        if (target) target.items.push(sc);
        else clipClusters.push({ centerPos: sc.pos, items: [sc] });
      }
      for (const cl of clipClusters) {
        signal?.throwIfAborted();
        const byRead = new Map();
        for (const item of cl.items) {
          if (!byRead.has(item.readIdx)) byRead.set(item.readIdx, item);
        }
        const uniqueItems = [...byRead.values()];
        const clipCount = uniqueItems.length;
        if (clipCount < Math.max(minDepth, 3)) continue;

        // Exclude restriction-cut linearized plasmid adapters where full-length reads wrap to the same cut locus
        const fullCutReads = uniqueItems.filter((it) => it.fullPlasmidCut).length;
        if (fullCutReads / clipCount >= 0.75) continue;

        // Require stacking clearly above background random read-end clipping
        const bgClips = Math.max(0, totalSideReads - clipCount);
        if (bgClips > 2) {
          const expected = (bgClips * 7) / Math.max(1, L);
          const minStack = Math.max(minDepth, 4, Math.ceil(expected + 4 * Math.sqrt(Math.max(expected, 1)) + 2));
          if (clipCount < minStack) continue;
        }

        // Aggregate identical clipped sequences and bound representative search so high-depth breakpoints stay linear
        const seqCounts = new Map();
        for (const item of uniqueItems) {
          seqCounts.set(item.clipOut, (seqCounts.get(item.clipOut) || 0) + 1);
        }
        const rankedSeqs = [...seqCounts.entries()].sort((a, b) => b[1] - a[1]);
        const maxRepCandidates = Math.min(16, rankedSeqs.length);
        const maxComparePeers = Math.min(128, rankedSeqs.length);
        let bestRepSeq = rankedSeqs[0][0];
        let bestSampleScore = 0;
        for (let a = 0; a < maxRepCandidates; a++) {
          const candSeq = rankedSeqs[a][0];
          let score = rankedSeqs[a][1];
          for (let b = 0; b < maxComparePeers; b++) {
            if (a === b) continue;
            if (clipOutSimilarity(candSeq, rankedSeqs[b][0]) >= 0.68) {
              score += rankedSeqs[b][1];
            }
          }
          if (score > bestSampleScore) {
            bestSampleScore = score;
            bestRepSeq = candSeq;
          }
        }
        let bestAgreeCount = 0;
        for (let idx = 0; idx < rankedSeqs.length; idx++) {
          if ((idx & 255) === 0) signal?.throwIfAborted();
          const [seq, count] = rankedSeqs[idx];
          if (seq === bestRepSeq || clipOutSimilarity(bestRepSeq, seq) >= 0.68) {
            bestAgreeCount += count;
          }
        }
        if (bestAgreeCount < Math.max(minDepth, 3) || (bestAgreeCount / clipCount) < 0.65) continue;

        const posFreq = new Map();
        const clipLens = [];
        for (const item of uniqueItems) {
          posFreq.set(item.pos, (posFreq.get(item.pos) || 0) + 1);
          clipLens.push(item.clipLen);
        }
        let modalPos = uniqueItems[0].pos;
        let modalCnt = 0;
        for (const [p, cnt] of posFreq.entries()) {
          if (cnt > modalCnt) {
            modalCnt = cnt;
            modalPos = p;
          }
        }

        // Exclude global untrimmed adapters (same clipped sequence appearing at multiple distant positions)
        const adapterLimit = Math.max(3, Math.floor(bestAgreeCount * 0.5));
        const distantMatchingReads = new Set();
        const adapterSimCache = new Map();
        for (let idx = 0; idx < sideClips.length; idx++) {
          if ((idx & 255) === 0) signal?.throwIfAborted();
          const other = sideClips[idx];
          if (circularDist(other.pos, modalPos) <= 15) continue;
          let matched = adapterSimCache.get(other.clipOut);
          if (matched === undefined) {
            matched = other.clipOut === bestRepSeq || clipOutSimilarity(bestRepSeq, other.clipOut) >= 0.62;
            adapterSimCache.set(other.clipOut, matched);
          }
          if (matched) {
            distantMatchingReads.add(other.readIdx);
            if (distantMatchingReads.size >= adapterLimit) break;
          }
        }
        if (distantMatchingReads.size >= adapterLimit) continue;

        const localDepth = Math.max(depthArr[modalPos], bestAgreeCount);
        const clipFraction = bestAgreeCount / localDepth;
        const minClipFrac = Math.min(minAltFraction, MIN_STRUCTURAL_CLIP_FRACTION);
        if (localDepth < minDepth || clipFraction < minClipFrac) continue;
        const explainedByIndel = variants.some(
          (v) => (v.type === 'INS' || v.type === 'DEL') && circularDist(v.start, modalPos) <= 30,
        ) || structuralAlerts.some(
          (a) => circularDist(a.start, modalPos) <= 35,
        );
        if (explainedByIndel) continue;

        clipLens.sort((a, b) => a - b);
        const medianClipLength = clipLens[Math.floor(clipLens.length / 2)];
        structuralAlerts.push({
          pos: modalPos + 1,
          start: modalPos,
          side,
          kind: 'SOFT_CLIP',
          clipCount: bestAgreeCount,
          depth: localDepth,
          clipFraction,
          medianClipLength,
          estimatedSize: null,
          features: featuresForSpan(modalPos, Math.min(L, modalPos + 1)),
        });
        warnings.push(
          `Structural discrepancy signal at ${ref.name}:${modalPos + 1} (${side} soft-clip pile-up in ${bestAgreeCount}/${localDepth} reads, ${(clipFraction * 100).toFixed(0)}%, median clip ${medianClipLength} bp).`,
        );
      }
    }
  }
  structuralAlerts.sort((a, b) => a.pos - b.pos);
  if (structuralAlerts.length) {
    warnings.push('A structural alert alone gives no exact sequence and does not change the consensus or VCF.');
  }
  if (structuralAlerts.length || variants.some((v) => v.type === 'INS')) {
    warnings.push('At a homopolymer, insertion boundaries and repeated-base counts may be uncertain.');
  }

  if (mappedReads > 0 && unmappedReads > 0 && (unmappedReads / reads.length) >= 0.5) {
    warnings.push(
      `${unmappedReads.toLocaleString()} of ${reads.length.toLocaleString()} reads (${((unmappedReads / reads.length) * 100).toFixed(1)}%) did not map to ${ref.name}.`,
    );
  }

  variants.sort((a, b) => (a.pos - b.pos) || a.type.localeCompare(b.type));

  const consensusSeq = consensusChars.join('');
  const consensusMatchesRef = consensusSeq === refSeq;
  const coveredPct = (coveredMinDepth / L) * 100;
  const breadth1x = (covered1x / L) * 100;
  const meanDepth = sumDepth / L;

  let verdict = 'PASS — Consensus matches reference (SNPs, indels & read-spanned SVs)';
  if (mappedReads === 0) {
    verdict = 'NO MAPPED READS';
  } else if (dropoutRegions.length > 0 && variants.length > 0) {
    verdict = `DISCREPANCIES & DROPOUTS (${variants.length} variant(s), ${dropoutRegions.length} low-depth gap(s))`;
  } else if (variants.length > 0) {
    verdict = `VARIANTS FOUND (${variants.length} discrepancy(ies))`;
  } else if (dropoutRegions.length > 0) {
    verdict = `INCOMPLETE COVERAGE (${coveredPct.toFixed(1)}% ≥ ${minDepth}×)`;
  } else if (structuralAlerts.length > 0) {
    verdict = `STRUCTURAL DISCREPANCY (${structuralAlerts.length} signal(s))`;
  } else if (!consensusMatchesRef) {
    verdict = 'CONSENSUS DIVERGENT (sub-threshold alternate majority)';
  }

  // Exact integer-aligned coverage profile (for linear & circular rings)
  const nBins = Math.min(240, L);
  const profile = Array.from({ length: nBins }, (_, idx) => {
    const start = Math.floor((idx * L) / nBins);
    const end = Math.floor(((idx + 1) * L) / nBins);
    let s = 0;
    let mx = 0;
    for (let k = start; k < end; k++) {
      s += depthArr[k];
      if (depthArr[k] > mx) mx = depthArr[k];
    }
    return {
      start,
      end,
      meanDepth: end > start ? s / (end - start) : 0,
      maxDepth: mx,
    };
  });

  // Consensus FASTA & Spec-compliant Discrepancy VCF 4.2
  const fastaLines = [`>${ref.name}_consensus length=${consensusSeq.length} circular=${isCircular}`];
  for (let i = 0; i < consensusSeq.length; i += 70) {
    fastaLines.push(consensusSeq.slice(i, i + 70));
  }
  const consensusFasta = `${fastaLines.join('\n')}\n`;

  const vcfLines = [
    '##fileformat=VCFv4.2',
    `##contig=<ID=${ref.name},length=${L}>`,
    '##INFO=<ID=TYPE,Number=1,Type=String,Description="Variant class (SNP, DEL, INS)">',
    '##INFO=<ID=DP,Number=1,Type=Integer,Description="Quality-filtered read depth at locus">',
    '##INFO=<ID=AF,Number=A,Type=Float,Description="Alternate allele fraction">',
    '##INFO=<ID=FEATURE,Number=.,Type=String,Description="Overlapping reference feature(s)">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
  ];
  for (const v of variants) {
    const featStr = v.features.length
      ? `;FEATURE=${v.features.map(escapeVcfInfoValue).join(',')}`
      : '';
    vcfLines.push(`${ref.name}\t${v.pos}\t.\t${v.ref}\t${v.alt}\t.\tPASS\tTYPE=${v.type};DP=${v.depth};AF=${v.altFraction.toFixed(4)}${featStr}`);
  }
  const variantsVcf = `${vcfLines.join('\n')}\n`;

  return {
    plasmidName: ref.name,
    length: L,
    circular: isCircular,
    features: normalizedFeatures,
    verdict,
    consensusMatchesRef,
    minDepth,
    minAltFraction,
    totalReads: reads.length,
    mappedReads,
    unmappedReads,
    originSpanningReads,
    meanIdentity: mappedReads > 0 ? (sumIdentity / mappedReads) * 100 : 0,
    meanDepth,
    maxDepth,
    breadth1x,
    coveredMinDepthPct: coveredPct,
    variants,
    dropoutRegions,
    structuralAlerts,
    profile,
    consensusLength: consensusSeq.length,
    consensusFasta,
    variantsVcf,
    warnings,
  };
}
